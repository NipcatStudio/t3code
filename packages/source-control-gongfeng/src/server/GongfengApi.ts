import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import * as Stream from "effect/Stream";
import { normalizeGongfengHost, parsePullRequestUrl } from "../shared/definition.ts";
import * as GongfengCredentials from "./GongfengCredentials.ts";

const NO_REDIRECT: RequestInit = { redirect: "manual" };
const MAX_REDIRECTS = 3;
const TIMEOUT = Duration.seconds(30);
const CONCURRENCY = 4;
const DEFAULT_PER_PAGE = 100;
const MAX_PAGES = 10;
const GLOBAL_ID_CACHE_CAPACITY = 512;
const USER_CACHE_TTL = Duration.minutes(5);
const MAX_PROBLEM_TEXT = 300;
const MAX_RESPONSE_BYTES = 8 * 1024 * 1024;
const normalizeHost = (host: string) => normalizeGongfengHost(host) ?? host;

export const GongfengApiFailure = Schema.Literals([
  "unauthenticated",
  "forbidden",
  "rate-limited",
  "not-found",
  "failed",
]);

export class GongfengApiError extends Schema.TaggedError<GongfengApiError>()("GongfengApiError", {
  host: Schema.String,
  operation: Schema.String,
  status: Schema.NullOr(Schema.Int),
  reason: GongfengApiFailure,
  detail: Schema.String,
  userFacingDetail: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Tencent Gongfeng ${this.operation} failed on ${this.host}: ${this.detail}`;
  }
}

const isGongfengApiError = Schema.is(GongfengApiError);

export interface GongfengApiRequest {
  readonly host: string;
  readonly operation: string;
  readonly method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  /** Relative to `/api/v3`, starting with `/`. */
  readonly path: string;
  readonly query?: Readonly<Record<string, string | number | boolean | undefined>>;
  readonly body?: unknown;
  readonly maxResponseBytes?: number;
}

export interface GongfengApiResponse {
  readonly status: number;
  readonly text: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
}

export interface GongfengUser {
  readonly id: number;
  readonly username: string;
  readonly name: string | null;
  readonly avatarUrl: string | null;
}

export interface GongfengPagedResult<A> {
  readonly items: ReadonlyArray<A>;
  readonly nextPage: number | null;
  readonly totalPages: number | null;
  readonly total: number | null;
  readonly truncated: boolean;
}

export class GongfengApi extends Context.Service<
  GongfengApi,
  {
    readonly request: (
      input: GongfengApiRequest,
    ) => Effect.Effect<GongfengApiResponse, GongfengApiError>;
    readonly json: <A, I>(
      input: GongfengApiRequest,
      schema: Schema.Codec<A, I>,
    ) => Effect.Effect<A, GongfengApiError>;
    readonly pages: <A, I>(
      input: GongfengApiRequest & {
        readonly perPage?: number;
        readonly maxPages?: number;
        readonly startPage?: number;
      },
      schema: Schema.Codec<A, I>,
    ) => Effect.Effect<GongfengPagedResult<A>, GongfengApiError>;
    readonly getCurrentUser: (host: string) => Effect.Effect<GongfengUser, GongfengApiError>;
    readonly resolveMergeRequest: (
      input: MergeRequestLookup,
    ) => Effect.Effect<GongfengMergeRequestRaw, GongfengApiError>;
    readonly resolveMergeRequestGlobalId: (input: {
      readonly host: string;
      readonly repository: string;
      readonly iid: number;
    }) => Effect.Effect<number, GongfengApiError>;
    readonly rememberMergeRequestGlobalId: (input: {
      readonly host: string;
      readonly repository: string;
      readonly iid: number;
      readonly globalId: number;
    }) => void;
    readonly forgetMergeRequestGlobalId: (input?: {
      readonly host?: string;
      readonly repository?: string;
      readonly iid?: number;
    }) => void;
  }
>()("@t3tools/source-control-gongfeng/server/GongfengApi") {}

const decodeProblem = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      message: Schema.optional(Schema.Unknown),
      error: Schema.optional(Schema.String),
      error_description: Schema.optional(Schema.String),
    }),
  ),
);

const GongfengUserRaw = Schema.Struct({
  id: Schema.Number,
  username: Schema.String,
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
const decodeUserRaw = Schema.decodeEffect(Schema.fromJsonString(GongfengUserRaw));

interface MergeRequestLookup {
  readonly host: string;
  readonly operation: string;
  readonly repository: string;
  readonly iid: number;
}

const MergeRequestIdRaw = Schema.Struct({
  id: Schema.optional(Schema.Int),
  global_id: Schema.optional(Schema.Int),
  iid: Schema.Int,
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  target_project_id: Schema.optional(Schema.NullOr(Schema.Int)),
});

export const GongfengActorRaw = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Number)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
export type GongfengActorRaw = typeof GongfengActorRaw.Type;

const GongfengReviewerRaw = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Number)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
  reviewer: Schema.optional(Schema.NullOr(GongfengActorRaw)),
});

export const GongfengMergeRequestRaw = Schema.Struct({
  ...MergeRequestIdRaw.fields,
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  source_branch: Schema.String,
  target_branch: Schema.String,
  source_commit: Schema.optional(Schema.NullOr(Schema.String)),
  target_commit: Schema.optional(Schema.NullOr(Schema.String)),
  base_commit: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  merge_commit_sha: Schema.optional(Schema.NullOr(Schema.String)),
  merge_status: Schema.optional(Schema.NullOr(Schema.String)),
  work_in_progress: Schema.optional(Schema.NullOr(Schema.Boolean)),
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(GongfengActorRaw)),
  assignee: Schema.optional(Schema.NullOr(GongfengActorRaw)),
  assignees: Schema.optional(Schema.NullOr(Schema.Array(GongfengActorRaw))),
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(GongfengReviewerRaw))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  changes_count: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  source_project_id: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type GongfengMergeRequestRaw = typeof GongfengMergeRequestRaw.Type;

function matchingId(input: MergeRequestLookup, mr: typeof MergeRequestIdRaw.Type) {
  if (mr.iid !== input.iid || mr.iid <= 0) return null;
  const id = mr.global_id ?? mr.id;
  if (id === undefined || id <= 0 || (mr.id !== undefined && mr.id !== id)) return null;
  if (mr.web_url) {
    const link = parsePullRequestUrl(mr.web_url);
    if (
      !link ||
      link.host !== normalizeHost(input.host) ||
      link.number !== input.iid ||
      link.repository !== input.repository
    )
      return null;
  }
  return id;
}

const REDIRECTS = new Set([301, 302, 303, 307, 308]);
const METHOD_PRESERVING = new Set([307, 308]);

export function gongfengRedirectTarget(
  method: string,
  origin: string,
  from: string,
  response: { readonly status: number; readonly location: string | undefined },
): string | null {
  if (!REDIRECTS.has(response.status) || response.location === undefined) return null;
  if (method !== "GET" && !METHOD_PRESERVING.has(response.status)) return null;
  const target = URL.parse(response.location, from);
  return target !== null &&
    target.origin === origin &&
    target.username === "" &&
    target.password === "" &&
    target.pathname.startsWith("/api/v3/")
    ? target.href
    : null;
}

export function encodeGongfengProjectPath(repository: string): string {
  return encodeURIComponent(repository.replace(/^\/+|\/+$/gu, "").replace(/\.git$/iu, ""));
}

const reasonForStatus = (status: number): typeof GongfengApiFailure.Type =>
  status === 401
    ? "unauthenticated"
    : status === 403
      ? "forbidden"
      : status === 429
        ? "rate-limited"
        : status === 404
          ? "not-found"
          : "failed";

const boundedText = (text: string | undefined): string | undefined => {
  const line = text?.replace(/\s+/gu, " ").trim();
  if (!line) return undefined;
  return line.length > MAX_PROBLEM_TEXT ? `${line.slice(0, MAX_PROBLEM_TEXT)}…` : line;
};

const problemDetail = (text: string): string | undefined => {
  const parsed = Option.getOrUndefined(decodeProblem(text));
  if (!parsed) return undefined;
  if (typeof parsed.message === "string") return boundedText(parsed.message);
  if (parsed.error_description) return boundedText(parsed.error_description);
  if (parsed.error) return boundedText(parsed.error);
  if (parsed.message !== undefined && parsed.message !== null) {
    try {
      return boundedText(JSON.stringify(parsed.message));
    } catch {
      return undefined;
    }
  }
  return undefined;
};

const parseHeaderInt = (value: string | undefined): number | null => {
  if (!value) return null;
  const trimmed = value.trim();
  if (!/^\d+$/u.test(trimmed)) return null;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
};

const credentialFailureReason = (
  error: GongfengCredentials.GongfengCredentialUnavailableError,
): typeof GongfengApiFailure.Type =>
  error._tag === "GongfengHostDisallowedError" ? "forbidden" : "unauthenticated";

/** @public */
export const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;
  const credentials = yield* GongfengCredentials.GongfengCredentials;
  const semaphore = yield* Semaphore.make(CONCURRENCY);

  // (host, repository, iid) -> globalId LRU cache (Map preserves insertion order)
  const globalIdLru = new Map<string, number>();

  const lruKey = (host: string, repository: string, iid: number) =>
    `${normalizeHost(host)}\n${repository.trim()}\n${iid}`;

  const rememberMergeRequestGlobalId = (input: {
    readonly host: string;
    readonly repository: string;
    readonly iid: number;
    readonly globalId: number;
  }) => {
    const key = lruKey(input.host, input.repository, input.iid);
    if (globalIdLru.has(key)) {
      globalIdLru.delete(key);
    } else if (globalIdLru.size >= GLOBAL_ID_CACHE_CAPACITY) {
      const oldest = globalIdLru.keys().next().value;
      if (oldest !== undefined) globalIdLru.delete(oldest);
    }
    globalIdLru.set(key, input.globalId);
  };

  const peekGlobalId = (host: string, repository: string, iid: number): number | undefined => {
    const key = lruKey(host, repository, iid);
    const value = globalIdLru.get(key);
    if (value !== undefined) {
      globalIdLru.delete(key);
      globalIdLru.set(key, value);
    }
    return value;
  };

  const forgetMergeRequestGlobalId = (scope?: {
    readonly host?: string;
    readonly repository?: string;
    readonly iid?: number;
  }) => {
    if (
      !scope ||
      (scope.host === undefined && scope.repository === undefined && scope.iid === undefined)
    ) {
      globalIdLru.clear();
      return;
    }
    const hostPrefix = scope.host !== undefined ? normalizeHost(scope.host) : null;
    const repoMatch = scope.repository?.trim() ?? null;
    for (const key of globalIdLru.keys()) {
      const [h, r, i] = key.split("\n");
      if (hostPrefix !== null && h !== hostPrefix) continue;
      if (repoMatch !== null && r !== repoMatch) continue;
      if (scope.iid !== undefined && Number(i) !== scope.iid) continue;
      globalIdLru.delete(key);
    }
  };

  const fail = (
    input: Pick<GongfengApiRequest, "host" | "operation">,
    fields: Pick<GongfengApiError, "status" | "reason" | "detail"> & {
      readonly userFacingDetail?: string;
      readonly cause?: unknown;
    },
  ) =>
    new GongfengApiError({
      host: input.host,
      operation: input.operation,
      status: fields.status,
      reason: fields.reason,
      detail: fields.detail,
      ...(fields.userFacingDetail === undefined
        ? {}
        : { userFacingDetail: fields.userFacingDetail }),
      ...(fields.cause === undefined ? {} : { cause: fields.cause }),
    });

  const executeOnce = Effect.fnUntraced(function* (
    host: string,
    input: GongfengApiRequest,
    credential: GongfengCredentials.GongfengCredential,
  ) {
    const authHeader = GongfengCredentials.gongfengAuthHeader(Redacted.value(credential.token));
    if (authHeader === null) {
      return yield* fail(input, {
        status: null,
        reason: "unauthenticated",
        detail: `The Tencent Gongfeng token for ${host} is invalid.`,
      });
    }
    const origin = `https://${host}`;
    const method = input.method ?? "GET";
    const startUrl = new URL(`${origin}/api/v3${input.path}`);
    for (const [key, value] of Object.entries(input.query ?? {})) {
      if (value !== undefined) {
        startUrl.searchParams.set(key, String(value));
      }
    }

    const send = (url: string) => {
      const base = HttpClientRequest.make(method)(url).pipe(
        HttpClientRequest.setHeaders({
          accept: "application/json",
          "user-agent": "t3code",
          ...authHeader,
        }),
      );
      return Effect.gen(function* () {
        const response = yield* httpClient
          .execute(
            input.body === undefined
              ? base
              : base.pipe(HttpClientRequest.bodyJsonUnsafe(input.body)),
          )
          .pipe(
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.provideService(FetchHttpClient.RequestInit, NO_REDIRECT),
          );
        const limit = input.maxResponseBytes ?? MAX_RESPONSE_BYTES;
        const tooLarge = fail(input, {
          status: response.status,
          reason: "failed",
          detail: `Tencent Gongfeng response exceeds the ${limit} byte limit.`,
        });
        if (Number(response.headers["content-length"]) > limit) return yield* tooLarge;
        let bytes = 0;
        let text = "";
        if (response.status !== 204 && response.status !== 205 && response.status !== 304) {
          const decoder = new TextDecoder();
          yield* Stream.runForEach(response.stream, (chunk) => {
            bytes += chunk.byteLength;
            if (bytes > limit) return Effect.fail(tooLarge);
            text += decoder.decode(chunk, { stream: true });
            return Effect.void;
          });
          text += decoder.decode();
        }
        const headers: Record<string, string | undefined> = {};
        for (const [key, value] of Object.entries(response.headers)) {
          headers[key.toLowerCase()] = value;
        }
        return {
          status: response.status,
          location: headers.location,
          headers,
          text,
        };
      }).pipe(
        Effect.timeout(TIMEOUT),
        Effect.mapError((cause) =>
          isGongfengApiError(cause)
            ? cause
            : fail(input, {
                status: null,
                reason: "failed",
                detail: `Could not reach Tencent Gongfeng on ${host}.`,
                cause,
              }),
        ),
      );
    };

    let currentUrl = startUrl.href;
    let response = yield* send(currentUrl);
    for (let hop = 0; hop < MAX_REDIRECTS; hop++) {
      const next = gongfengRedirectTarget(method, origin, currentUrl, response);
      if (next === null) break;
      currentUrl = next;
      response = yield* send(currentUrl);
    }
    return response;
  });

  const userCache = yield* Cache.makeWith(
    (host: string) =>
      requestImpl({
        host,
        operation: "getCurrentUser",
        path: "/user",
      }).pipe(
        Effect.flatMap((res) =>
          decodeUserRaw(res.text).pipe(
            Effect.mapError((cause) =>
              fail(
                { host, operation: "getCurrentUser" },
                {
                  status: res.status,
                  reason: "failed",
                  detail: "Tencent Gongfeng returned an unreadable user profile.",
                  cause,
                },
              ),
            ),
          ),
        ),
        Effect.map((user): GongfengUser => ({
          id: user.id,
          username: user.username.trim(),
          name: user.name?.trim() || null,
          avatarUrl: user.avatar_url?.trim() || null,
        })),
      ),
    {
      capacity: 16,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? USER_CACHE_TTL : Duration.zero),
    },
  );

  function requestImpl(
    input: GongfengApiRequest,
  ): Effect.Effect<GongfengApiResponse, GongfengApiError> {
    return semaphore.withPermits(1)(
      Effect.gen(function* () {
        const host = normalizeHost(input.host);
        const allowed = yield* credentials.isAllowedHost(host);
        if (!allowed) {
          return yield* fail(input, {
            status: null,
            reason: "forbidden",
            detail: `Host ${host} is not an allowed Tencent Gongfeng host.`,
          });
        }
        yield* Effect.annotateCurrentSpan({
          "gongfeng.host": host,
          "gongfeng.operation": input.operation,
          "http.request.method": input.method ?? "GET",
        });

        const getCredential = () =>
          credentials.get(host).pipe(
            Effect.mapError((cause) =>
              fail(input, {
                status: null,
                reason: credentialFailureReason(cause),
                detail: cause.message,
                userFacingDetail: cause.message,
                cause,
              }),
            ),
          );

        const firstCredential = yield* getCredential();
        let response = yield* executeOnce(host, input, firstCredential);

        if (response.status === 401) {
          yield* credentials.invalidate(host);
          yield* Cache.invalidate(userCache, host);
          // Retry once on idempotent GET if credential refresh yields a newer token.
          if ((input.method ?? "GET") === "GET") {
            const refreshed = yield* getCredential().pipe(Effect.option);
            if (
              Option.isSome(refreshed) &&
              Redacted.value(refreshed.value.token) !== Redacted.value(firstCredential.token)
            ) {
              response = yield* executeOnce(host, input, refreshed.value);
            }
          }
        }

        yield* Effect.annotateCurrentSpan({ "http.response.status_code": response.status });
        if (response.status >= 200 && response.status < 300) {
          return {
            status: response.status,
            text: response.text,
            headers: response.headers,
          };
        }

        if (response.status >= 300 && response.status < 400) {
          return yield* fail(input, {
            status: response.status,
            reason: "failed",
            detail: `Tencent Gongfeng returned an untrusted redirect (HTTP ${response.status}).`,
          });
        }

        return yield* fail(input, {
          status: response.status,
          reason: reasonForStatus(response.status),
          detail:
            problemDetail(response.text) ?? `Tencent Gongfeng answered HTTP ${response.status}.`,
        });
      }),
    );
  }

  const json = <A, I>(
    input: GongfengApiRequest,
    schema: Schema.Codec<A, I>,
  ): Effect.Effect<A, GongfengApiError> =>
    requestImpl(input).pipe(
      Effect.flatMap((response) =>
        Schema.decodeEffect(Schema.fromJsonString(schema))(response.text).pipe(
          Effect.mapError((cause) =>
            fail(input, {
              status: response.status,
              reason: "failed",
              detail: "Tencent Gongfeng returned an unreadable JSON response.",
              cause,
            }),
          ),
        ),
      ),
    );

  const pages = Effect.fn("GongfengApi.pages")(function* <A, I>(
    input: GongfengApiRequest & {
      readonly perPage?: number;
      readonly maxPages?: number;
      readonly startPage?: number;
    },
    schema: Schema.Codec<A, I>,
  ): Effect.fn.Return<GongfengPagedResult<A>, GongfengApiError> {
    const perPage = input.perPage ?? DEFAULT_PER_PAGE;
    const maxPages = input.maxPages ?? MAX_PAGES;
    const items: Array<A> = [];
    let currentPage = input.startPage ?? 1;
    let nextPage: number | null = null;
    let totalPages: number | null = null;
    let total: number | null = null;
    let truncated = false;

    const arraySchema = Schema.Array(schema);

    for (let fetched = 0; fetched < maxPages; fetched++) {
      const response = yield* requestImpl({
        ...input,
        query: {
          ...input.query,
          per_page: perPage,
          page: currentPage,
        },
      });
      const batch = yield* Schema.decodeEffect(Schema.fromJsonString(arraySchema))(
        response.text,
      ).pipe(
        Effect.mapError((cause) =>
          fail(input, {
            status: response.status,
            reason: "failed",
            detail: "Tencent Gongfeng returned an unreadable paged list.",
            cause,
          }),
        ),
      );
      items.push(...batch);
      totalPages = parseHeaderInt(response.headers["x-total-pages"]) ?? totalPages;
      total = parseHeaderInt(response.headers["x-total"]) ?? total;
      const headerNext = parseHeaderInt(response.headers["x-next-page"]);
      if (headerNext !== null && headerNext > currentPage) {
        nextPage = headerNext;
      } else if (totalPages !== null && currentPage < totalPages) {
        nextPage = currentPage + 1;
      } else if (headerNext === null && totalPages === null && batch.length >= perPage) {
        nextPage = currentPage + 1;
      } else {
        nextPage = null;
      }
      if (nextPage === null || batch.length === 0) {
        nextPage = null;
        break;
      }
      if (fetched + 1 >= maxPages) {
        truncated = true;
        break;
      }
      currentPage = nextPage;
    }

    return { items, nextPage, totalPages, total, truncated };
  });

  const resolveMergeRequest = Effect.fn("GongfengApi.resolveMergeRequest")(function* (
    input: MergeRequestLookup,
  ) {
    const project = `/projects/${encodeGongfengProjectPath(input.repository)}`;
    const mismatch = fail(input, {
      status: null,
      reason: "failed",
      detail: "Tencent Gongfeng returned an inconsistent merge request identity.",
    });
    const detail = (path: string) =>
      json({ host: input.host, operation: input.operation, path }, GongfengMergeRequestRaw);
    const mr = yield* detail(`${project}/merge_request/iid/${input.iid}`).pipe(
      Effect.catchIf(
        (error) => error.status === 404 || error.status === 405,
        () =>
          Effect.gen(function* () {
            const rows = yield* json(
              {
                host: input.host,
                operation: input.operation,
                path: `${project}/merge_requests`,
                query: { iid: input.iid },
              },
              Schema.Array(MergeRequestIdRaw),
            );
            const matches = rows.filter((row) => row.iid === input.iid);
            const row = matches[0];
            if (!row)
              return yield* fail(input, {
                status: 404,
                reason: "not-found",
                detail: "Merge request not found.",
              });
            const id = matchingId(input, row);
            if (matches.length !== 1 || id === null) return yield* mismatch;
            const result = yield* detail(`${project}/merge_request/${id}`);
            if (
              matchingId(input, result) !== id ||
              (row.target_project_id != null &&
                result.target_project_id != null &&
                row.target_project_id !== result.target_project_id)
            )
              return yield* mismatch;
            return result;
          }),
      ),
    );
    const globalId = matchingId(input, mr);
    if (globalId === null) return yield* mismatch;
    rememberMergeRequestGlobalId({ ...input, globalId });
    return { ...mr, id: globalId };
  });

  const resolveMergeRequestGlobalId = Effect.fn("GongfengApi.resolveMergeRequestGlobalId")(
    function* (input: Omit<MergeRequestLookup, "operation">) {
      const cached = peekGlobalId(input.host, input.repository, input.iid);
      if (cached !== undefined) return cached;
      const mr = yield* resolveMergeRequest({ ...input, operation: "resolveMergeRequestGlobalId" });
      return mr.id;
    },
  );

  return GongfengApi.of({
    request: requestImpl,
    json,
    pages,
    getCurrentUser: Effect.fn("GongfengApi.getCurrentUser")(function* (host) {
      return yield* Cache.get(userCache, normalizeHost(host));
    }),
    resolveMergeRequest,
    resolveMergeRequestGlobalId,
    rememberMergeRequestGlobalId,
    forgetMergeRequestGlobalId,
  });
});

export const layer = Layer.effect(GongfengApi, make);
