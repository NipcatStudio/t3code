import { NonNegativeInt, TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestReviewKitItem,
  PullRequestReviewKitResponse,
} from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

const HEALTH_POSITIVE_TTL_MS = 15_000;
const HEALTH_NEGATIVE_TTL_MS = 20_000;
const HEALTH_TIMEOUT = Duration.millis(800);
const MR_QUERY_TIMEOUT = Duration.seconds(4);
const MR_CACHE_TTL_MS = 60_000;
const MR_CACHE_CAPACITY = 512;
const MAX_BATCH_URLS = 50;
const CONCURRENCY = 4;
const NO_REDIRECT: RequestInit = { redirect: "manual" };

const DEFAULT_CANDIDATES = [
  { baseUrl: "http://127.0.0.1:8766", healthPath: "/api/lens/health", mode: "lens" as const },
  { baseUrl: "http://127.0.0.1:8780", healthPath: "/api/lens/health", mode: "lens" as const },
  { baseUrl: "http://127.0.0.1:8765", healthPath: "/api/health", mode: "hub" as const },
] as const;

type ProbeMode = "lens" | "hub";

interface HealthProbeCandidate {
  readonly baseUrl: string;
  readonly healthPath: string;
  readonly mode: ProbeMode;
}

interface CachedHealth {
  readonly available: boolean;
  readonly baseUrl: string | null;
  readonly mode: ProbeMode | null;
  readonly expiresAt: number;
}

interface CachedMrItem {
  readonly item: PullRequestReviewKitItem;
  readonly expiresAt: number;
}

const HealthPayloadSchema = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  mode: Schema.optional(Schema.String),
});
const decodeHealthPayload = Schema.decodeUnknownOption(Schema.fromJsonString(HealthPayloadSchema));

const LensMrPayloadSchema = Schema.Struct({
  ok: Schema.optional(Schema.Boolean),
  hasMetadata: Schema.optional(Schema.Boolean),
  round: Schema.optional(Schema.NullOr(Schema.Number)),
  counts: Schema.optional(
    Schema.NullOr(
      Schema.Struct({
        findings: Schema.optional(Schema.NullOr(Schema.Number)),
        blocking: Schema.optional(Schema.NullOr(Schema.Number)),
        openAsks: Schema.optional(Schema.NullOr(Schema.Number)),
      }),
    ),
  ),
  sticky: Schema.optional(Schema.Unknown),
  findings: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  asks: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
});
const decodeLensMrPayload = Schema.decodeUnknownOption(Schema.fromJsonString(LensMrPayloadSchema));

const HubSessionsPayloadSchema = Schema.Union([
  Schema.Array(Schema.Unknown),
  Schema.Struct({
    sessions: Schema.optional(Schema.Array(Schema.Unknown)),
    items: Schema.optional(Schema.Array(Schema.Unknown)),
  }),
]);
const decodeHubSessionsPayload = Schema.decodeUnknownOption(
  Schema.fromJsonString(HubSessionsPayloadSchema),
);

const ENVELOPE_MARKER_RX = /<!--\s*(?:nipcat-review-kit:v1|nipcat:v1|review-kit:v1)\b([^>]*)-->/iu;
const ROUND_ATTR_RX = /\bround\s*=\s*"?(\d+)"?/iu;
const FINDINGS_ATTR_RX = /\bfindings\s*=\s*"?(\d+)"?/iu;
const BLOCKING_ATTR_RX = /\bblocking\s*=\s*"?(\d+)"?/iu;
const OPEN_ASKS_ATTR_RX = /\bopenAsks\s*=\s*"?(\d+)"?/iu;

function toNonNegativeInt(value: number | null | undefined) {
  if (value === null || value === undefined || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return NonNegativeInt.make(Math.floor(value));
}

function isLoopbackHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "127.0.0.1" || lower === "localhost" || lower === "[::1]" || lower === "::1";
}

/**
 * Validates `NIPCAT_REVIEW_LENS_URL` against SSRF: allows loopback `http://` or `https://`
 * origins only, with no embedded credentials, query string, or fragment.
 */
export function validateReviewLensBaseUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = URL.parse(trimmed);
  if (parsed === null) return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.protocol === "http:") {
    if (!isLoopbackHostname(parsed.hostname)) return null;
  } else if (parsed.protocol !== "https:") {
    return null;
  }
  const cleanPath = parsed.pathname.replace(/\/+$/u, "");
  return `${parsed.origin}${cleanPath}`;
}

export function isValidReviewKitMrUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 2048) return false;
  const parsed = URL.parse(trimmed);
  if (parsed === null) return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (parsed.username !== "" || parsed.password !== "") return false;
  return true;
}

function normalizeMrUrl(raw: string): string {
  const parsed = URL.parse(raw.trim());
  if (parsed === null) return raw.trim();
  parsed.hash = "";
  return parsed.href.replace(/\/+$/u, "");
}

/**
 * L1 zero-network scanner: extracts Review Kit metadata summary directly from cached PR/MR
 * comment bodies without performing any HTTP request.
 */
export function scanReviewKitMetadataFromBodies(
  bodies: ReadonlyArray<string>,
): PullRequestReviewKitItem | null {
  let matched = false;
  let round: number | undefined;
  let findings: number | undefined;
  let blocking: number | undefined;
  let openAsks: number | undefined;

  for (const body of bodies) {
    const match = ENVELOPE_MARKER_RX.exec(body);
    if (!match) continue;
    matched = true;
    const attrs = match[1] ?? "";
    const parsedRound = Number(ROUND_ATTR_RX.exec(attrs)?.[1]);
    if (Number.isSafeInteger(parsedRound) && parsedRound >= 0) {
      round = round === undefined ? parsedRound : Math.max(round, parsedRound);
    }
    const parsedFindings = Number(FINDINGS_ATTR_RX.exec(attrs)?.[1]);
    if (Number.isSafeInteger(parsedFindings) && parsedFindings >= 0) {
      findings = parsedFindings;
    }
    const parsedBlocking = Number(BLOCKING_ATTR_RX.exec(attrs)?.[1]);
    if (Number.isSafeInteger(parsedBlocking) && parsedBlocking >= 0) {
      blocking = parsedBlocking;
    }
    const parsedAsks = Number(OPEN_ASKS_ATTR_RX.exec(attrs)?.[1]);
    if (Number.isSafeInteger(parsedAsks) && parsedAsks >= 0) {
      openAsks = parsedAsks;
    }
  }

  if (!matched) return null;
  const r = toNonNegativeInt(round);
  const f = toNonNegativeInt(findings);
  const b = toNonNegativeInt(blocking);
  const a = toNonNegativeInt(openAsks);
  return {
    hasMetadata: true,
    ...(r === undefined ? {} : { round: r }),
    ...(f === undefined ? {} : { findings: f }),
    ...(b === undefined ? {} : { blocking: b }),
    ...(a === undefined ? {} : { openAsks: a }),
  };
}

function summarizeLensMrPayload(text: string): PullRequestReviewKitItem {
  const decoded = decodeLensMrPayload(text);
  if (Option.isNone(decoded)) return { hasMetadata: false };
  const data = decoded.value;
  const findingsList = data.findings ?? [];
  const asksList = data.asks ?? [];
  const hasMetadata = Boolean(
    data.hasMetadata === true ||
    (data.sticky !== undefined && data.sticky !== null) ||
    findingsList.length > 0 ||
    asksList.length > 0,
  );
  if (!hasMetadata) return { hasMetadata: false };

  const stickyObj =
    data.sticky && typeof data.sticky === "object"
      ? (data.sticky as Record<string, unknown>)
      : null;
  const stickyRound = typeof stickyObj?.round === "number" ? stickyObj.round : undefined;

  const findingsCount =
    data.counts?.findings ?? (findingsList.length > 0 ? findingsList.length : undefined);
  const blockingCount =
    data.counts?.blocking ??
    (findingsList.length > 0
      ? findingsList.filter((item) => {
          if (!item || typeof item !== "object") return false;
          const record = item as Record<string, unknown>;
          const severity = String(record.severity ?? record.level ?? "").toLowerCase();
          return (
            record.blocking === true ||
            severity === "blocking" ||
            severity === "blocker" ||
            severity === "high" ||
            severity === "critical" ||
            severity === "p0"
          );
        }).length
      : undefined);
  const openAsksCount =
    data.counts?.openAsks ??
    (asksList.length > 0
      ? asksList.filter((item) => {
          if (!item || typeof item !== "object") return true;
          const record = item as Record<string, unknown>;
          const status = String(record.status ?? "open").toLowerCase();
          return status !== "resolved" && status !== "closed";
        }).length
      : undefined);

  const round = toNonNegativeInt(data.round ?? stickyRound);
  const findings = toNonNegativeInt(findingsCount);
  const blocking = toNonNegativeInt(blockingCount);
  const openAsks = toNonNegativeInt(openAsksCount);

  return {
    hasMetadata: true,
    ...(round === undefined ? {} : { round }),
    ...(findings === undefined ? {} : { findings }),
    ...(blocking === undefined ? {} : { blocking }),
    ...(openAsks === undefined ? {} : { openAsks }),
  };
}

function isReadonlyArray(value: unknown): value is ReadonlyArray<unknown> {
  return Array.isArray(value);
}

function extractHubSessionUrls(text: string): ReadonlySet<string> {
  const decoded = decodeHubSessionsPayload(text);
  if (Option.isNone(decoded)) return new Set();
  const list = isReadonlyArray(decoded.value)
    ? decoded.value
    : (decoded.value.sessions ?? decoded.value.items ?? []);
  const urls = new Set<string>();
  for (const entry of list) {
    if (!entry || typeof entry !== "object") continue;
    const record = entry as Record<string, unknown>;
    for (const field of [record.mrUrl, record.mr_url, record.prUrl, record.url]) {
      if (typeof field === "string" && isValidReviewKitMrUrl(field)) {
        urls.add(normalizeMrUrl(field));
      }
    }
  }
  return urls;
}

export interface ReviewKitStatusProbeOptions {
  readonly readCachedActivityBodies?: (url: string) => Effect.Effect<ReadonlyArray<string> | null>;
  readonly candidates?: ReadonlyArray<HealthProbeCandidate>;
}

export interface ReviewKitStatusProbe {
  readonly query: (urls: ReadonlyArray<string>) => Effect.Effect<PullRequestReviewKitResponse>;
}

/**
 * Creates a dual-condition, multi-port loopback Review Kit status probe:
 * 1. Health probe (15s positive / 20s negative cache, 800ms timeout) across
 *    `NIPCAT_REVIEW_LENS_URL` or default loopback ports 8766 -> 8780 -> 8765.
 * 2. Two-tier MR metadata check (L1 cached activity scan + L2 loopback query with 60s LRU).
 */
export const makeReviewKitStatusProbe = Effect.fn("reviewKitStatus.makeReviewKitStatusProbe")(
  function* (options: ReviewKitStatusProbeOptions = {}): Effect.fn.Return<ReviewKitStatusProbe> {
    const maybeClient = yield* Effect.serviceOption(HttpClient.HttpClient);
    const semaphore = yield* Semaphore.make(CONCURRENCY);

    let healthCache: CachedHealth | null = null;
    const mrCache = new Map<string, CachedMrItem>();

    const getCachedMr = (key: string, now: number): PullRequestReviewKitItem | null => {
      const entry = mrCache.get(key);
      if (entry === undefined) return null;
      if (entry.expiresAt <= now) {
        mrCache.delete(key);
        return null;
      }
      // Refresh LRU position
      mrCache.delete(key);
      mrCache.set(key, entry);
      return entry.item;
    };

    const setCachedMr = (key: string, item: PullRequestReviewKitItem, now: number): void => {
      if (mrCache.has(key)) {
        mrCache.delete(key);
      } else if (mrCache.size >= MR_CACHE_CAPACITY) {
        const oldest = mrCache.keys().next().value;
        if (oldest !== undefined) mrCache.delete(oldest);
      }
      mrCache.set(key, { item, expiresAt: now + MR_CACHE_TTL_MS });
    };

    const fetchGet = Effect.fn("reviewKitStatus.fetchGet")(function* (
      url: string,
      timeout: Duration.Duration,
    ) {
      const runWithClient = Effect.fn("reviewKitStatus.runWithClient")(
        function* (client: HttpClient.HttpClient) {
          const response = yield* client
            .execute(
              HttpClientRequest.get(url).pipe(
                HttpClientRequest.setHeaders({ accept: "application/json" }),
              ),
            )
            .pipe(
              Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
              Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
            );
          const text = yield* response.text;
          return { status: response.status, text };
        },
        Effect.scoped,
        Effect.timeout(timeout),
        Effect.option,
      );

      if (Option.isSome(maybeClient)) {
        return yield* runWithClient(maybeClient.value);
      }
      return yield* Effect.flatMap(HttpClient.HttpClient, runWithClient).pipe(
        Effect.provide(FetchHttpClient.layer),
      );
    });

    const probeHealth = Effect.fn("reviewKitStatus.probeHealth")(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (healthCache !== null && healthCache.expiresAt > now) {
        return healthCache;
      }

      const env = yield* HostProcess.Environment;
      const rawConfigured = env.NIPCAT_REVIEW_LENS_URL?.trim();
      let candidates: ReadonlyArray<HealthProbeCandidate>;
      if (rawConfigured && rawConfigured.length > 0) {
        const validated = validateReviewLensBaseUrl(rawConfigured);
        if (validated === null) {
          healthCache = {
            available: false,
            baseUrl: null,
            mode: null,
            expiresAt: now + HEALTH_NEGATIVE_TTL_MS,
          };
          return healthCache;
        }
        candidates = [
          { baseUrl: validated, healthPath: "/api/lens/health", mode: "lens" },
          { baseUrl: validated, healthPath: "/api/health", mode: "hub" },
        ];
      } else {
        candidates = options.candidates ?? DEFAULT_CANDIDATES;
      }

      for (const candidate of candidates) {
        const result = yield* fetchGet(
          `${candidate.baseUrl}${candidate.healthPath}`,
          HEALTH_TIMEOUT,
        );
        if (Option.isNone(result) || result.value.status < 200 || result.value.status >= 300) {
          continue;
        }
        const parsed = decodeHealthPayload(result.value.text);
        if (Option.isSome(parsed) && parsed.value.ok === false) {
          continue;
        }
        healthCache = {
          available: true,
          baseUrl: candidate.baseUrl,
          mode: candidate.mode,
          expiresAt: now + HEALTH_POSITIVE_TTL_MS,
        };
        return healthCache;
      }

      healthCache = {
        available: false,
        baseUrl: null,
        mode: null,
        expiresAt: now + HEALTH_NEGATIVE_TTL_MS,
      };
      return healthCache;
    });

    const query = Effect.fn("reviewKitStatus.query")(function* (
      rawUrls: ReadonlyArray<string>,
    ): Effect.fn.Return<PullRequestReviewKitResponse> {
      const health = yield* probeHealth();
      if (!health.available || health.baseUrl === null || health.mode === null) {
        return {
          available: false,
          lensEmbedBaseUrl: null,
          items: {},
        };
      }

      const baseUrl = health.baseUrl;
      const mode = health.mode;
      const uniqueUrls: Array<string> = [];
      const seen = new Set<string>();
      for (const raw of rawUrls) {
        const trimmed = raw.trim();
        if (!isValidReviewKitMrUrl(trimmed)) continue;
        if (seen.has(trimmed)) continue;
        seen.add(trimmed);
        uniqueUrls.push(trimmed);
        if (uniqueUrls.length >= MAX_BATCH_URLS) break;
      }

      if (uniqueUrls.length === 0) {
        return {
          available: true,
          lensEmbedBaseUrl: TrimmedNonEmptyString.make(baseUrl),
          items: {},
        };
      }

      const now = yield* Clock.currentTimeMillis;
      let hubSessionUrls: ReadonlySet<string> | null = null;
      if (mode === "hub") {
        const sessionsRes = yield* fetchGet(`${baseUrl}/api/sessions`, MR_QUERY_TIMEOUT);
        hubSessionUrls =
          Option.isSome(sessionsRes) &&
          sessionsRes.value.status >= 200 &&
          sessionsRes.value.status < 300
            ? extractHubSessionUrls(sessionsRes.value.text)
            : new Set();
      }

      const resolvedEntries = yield* Effect.forEach(
        uniqueUrls,
        (url) =>
          semaphore.withPermits(1)(
            Effect.gen(function* () {
              const cacheKey = `${baseUrl}\n${normalizeMrUrl(url)}`;
              const cached = getCachedMr(cacheKey, now);
              if (cached !== null) {
                return [url, cached] as const;
              }

              // L1 zero-network fast path: check cached activity comment bodies if available.
              if (options.readCachedActivityBodies !== undefined) {
                const bodies = yield* options.readCachedActivityBodies(url);
                if (bodies !== null && bodies.length > 0) {
                  const scanned = scanReviewKitMetadataFromBodies(bodies);
                  if (scanned !== null) {
                    setCachedMr(cacheKey, scanned, now);
                    return [url, scanned] as const;
                  }
                }
              }

              // L2 loopback query path.
              let item: PullRequestReviewKitItem = { hasMetadata: false };
              if (mode === "hub") {
                if (hubSessionUrls !== null && hubSessionUrls.has(normalizeMrUrl(url))) {
                  item = { hasMetadata: true };
                }
              } else {
                const queryUrl = `${baseUrl}/api/lens/mr?url=${encodeURIComponent(url)}&summaryOnly=1`;
                const response = yield* fetchGet(queryUrl, MR_QUERY_TIMEOUT);
                if (
                  Option.isSome(response) &&
                  response.value.status >= 200 &&
                  response.value.status < 300
                ) {
                  item = summarizeLensMrPayload(response.value.text);
                }
              }

              setCachedMr(cacheKey, item, now);
              return [url, item] as const;
            }),
          ),
        { concurrency: CONCURRENCY },
      );

      const items: Record<string, PullRequestReviewKitItem> = {};
      for (const [url, item] of resolvedEntries) {
        items[url] = item;
      }

      return {
        available: true,
        lensEmbedBaseUrl: TrimmedNonEmptyString.make(baseUrl),
        items,
      };
    });

    return { query };
  },
);
