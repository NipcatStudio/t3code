import {
  requireSettingsSecretLiteral,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts/settingsSecretValue";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  definition,
  GONGFENG_PUBLIC_HOST,
  isDefaultGongfengHost,
  normalizeGongfengHost,
  parseExtraHosts,
  settings as settingsSchema,
} from "../shared/definition.ts";

export const GONGFENG_TOKEN_HINT =
  "Add a Tencent Gongfeng access token in Settings → Source control & issues, or set NIPCAT_GONGFENG_TOKEN / GONGFENG_TOKEN.";

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);
/** Invalid header characters can throw errors that leak the token. */
const HEADER_SAFE = /^[\x21-\x7e]+$/u;

export type GongfengCredentialSource = "settings" | "env" | "file";

export interface GongfengCredential {
  readonly host: string;
  readonly token: Redacted.Redacted<string>;
  readonly source: GongfengCredentialSource;
}

export class GongfengNotConfiguredError extends Schema.TaggedError<GongfengNotConfiguredError>()(
  "GongfengNotConfiguredError",
  { host: Schema.String },
) {
  override get message(): string {
    return GONGFENG_TOKEN_HINT;
  }
}

export class GongfengInvalidTokenError extends Schema.TaggedError<GongfengInvalidTokenError>()(
  "GongfengInvalidTokenError",
  { host: Schema.String },
) {
  override get message(): string {
    return "The Tencent Gongfeng access token contains invalid characters.";
  }
}

export class GongfengHostDisallowedError extends Schema.TaggedError<GongfengHostDisallowedError>()(
  "GongfengHostDisallowedError",
  { host: Schema.String },
) {
  override get message(): string {
    return `Host ${this.host} is not an allowed Tencent Gongfeng host. Add it to Additional hosts in Settings if it is a self-hosted Gongfeng instance.`;
  }
}

export type GongfengCredentialUnavailableError =
  | GongfengNotConfiguredError
  | GongfengInvalidTokenError
  | GongfengHostDisallowedError
  | SettingsSecretUnresolvedError;

export class GongfengCredentials extends Context.Service<
  GongfengCredentials,
  {
    readonly get: (
      host: string,
    ) => Effect.Effect<GongfengCredential, GongfengCredentialUnavailableError>;
    readonly invalidate: (host: string) => Effect.Effect<void>;
    readonly extraHosts: Effect.Effect<ReadonlySet<string>>;
    readonly isAllowedHost: (host: string) => Effect.Effect<boolean>;
  }
>()("@t3tools/source-control-gongfeng/server/GongfengCredentials") {}

/** Build the Gongfeng v3 auth header; supports `Bearer ` / `oauth2:` and `PRIVATE-TOKEN`. */
export function gongfengAuthHeader(
  rawToken: string,
):
  | { readonly authorization: string }
  | { readonly "private-token": string }
  | { readonly "oauth-token": string }
  | null {
  const trimmed = rawToken.trim();
  if (trimmed.length === 0) return null;
  if (/^bearer\s+/iu.test(trimmed)) {
    const value = trimmed.replace(/^bearer\s+/iu, "").trim();
    return HEADER_SAFE.test(value) ? { authorization: `Bearer ${value}` } : null;
  }
  if (/^oauth2:/iu.test(trimmed)) {
    const value = trimmed.slice("oauth2:".length).trim();
    return HEADER_SAFE.test(value) ? { "oauth-token": value } : null;
  }
  return HEADER_SAFE.test(trimmed) ? { "private-token": trimmed } : null;
}

/** Resolve the single host that environment tokens are scoped to (default: git.code.tencent.com). */
export function environmentTokenHost(env: Readonly<Record<string, string | undefined>>): string {
  const configured = env.NIPCAT_GONGFENG_ORIGIN?.trim() || env.GONGFENG_HOST?.trim();
  if (!configured) return GONGFENG_PUBLIC_HOST;
  return normalizeGongfengHost(configured) ?? GONGFENG_PUBLIC_HOST;
}

/** Restrict NIPCAT_GONGFENG_TOKEN / GONGFENG_TOKEN strictly to the configured env host. */
export function environmentToken(
  host: string,
  env: Readonly<Record<string, string | undefined>>,
): string | null {
  const target = normalizeHost(host);
  const bound = environmentTokenHost(env);
  if (target !== bound && target.split(":")[0] !== bound.split(":")[0]) {
    return null;
  }
  return env.NIPCAT_GONGFENG_TOKEN?.trim() || env.GONGFENG_TOKEN?.trim() || null;
}

function hostMatchesSet(host: string, hosts: ReadonlySet<string>): boolean {
  const normalized = normalizeHost(host);
  const hostname = normalized.split(":")[0] ?? "";
  return hosts.has(normalized) || (hostname.length > 0 && hosts.has(hostname));
}

function isAllowedWithExtra(
  host: string,
  extra: ReadonlySet<string>,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const normalized = normalizeHost(host);
  if (isDefaultGongfengHost(normalized)) return true;
  if (hostMatchesSet(normalized, extra)) return true;
  const envHost = environmentTokenHost(env);
  return normalized === envHost || normalized.split(":")[0] === envHost.split(":")[0];
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const environment = yield* HostProcess.Environment;
  const homeDirectory = yield* HostProcess.HomeDirectory;
  const fileSystem = yield* FileSystem.FileSystem;

  const readSavedSettings = sourceControlHost.settings.getWithSecrets(definition.kind).pipe(
    Effect.map((settings) => ({
      saved: readSourceControlHostSettings(
        settingsSchema,
        settings.sourceControlHosts[definition.kind],
      ),
      secretProviders: settings.secretProviders,
    })),
    Effect.orElseSucceed(() => ({
      saved: { token: "", extraHosts: "" },
      secretProviders: {},
    })),
  );

  const readExtraHosts = readSavedSettings.pipe(
    Effect.map(({ saved }) => parseExtraHosts(saved.extraHosts)),
  );

  const fromSettings = Effect.fn("GongfengCredentials.fromSettings")(function* (
    host: string,
    extra: ReadonlySet<string>,
  ) {
    if (!isAllowedWithExtra(host, extra, environment)) {
      return null;
    }
    const { saved, secretProviders } = yield* readSavedSettings;
    const literal = yield* requireSettingsSecretLiteral(saved.token, secretProviders);
    return literal.trim() || null;
  });

  /** Tier 3 read-only fallback token file, strictly limited to the default public Gongfeng host. */
  const fromReviewLensFile = Effect.fn("GongfengCredentials.fromReviewLensFile")(function* (
    host: string,
  ) {
    if (normalizeHost(host) !== GONGFENG_PUBLIC_HOST) return null;
    const baseHome = homeDirectory.replace(/[\\/]+$/u, "");
    const tokenPath = `${baseHome}/.config/review-lens/gongfeng.token`;
    const raw = yield* fileSystem.readFileString(tokenPath).pipe(Effect.orElseSucceed(() => null));
    if (raw === null) return null;
    const firstLine = raw
      .split(/\r?\n/u)
      .map((line) => line.trim())
      .find((line) => line.length > 0);
    return firstLine ?? null;
  });

  const validateToken = (host: string, raw: string, source: GongfengCredentialSource) =>
    gongfengAuthHeader(raw) === null
      ? Effect.fail(new GongfengInvalidTokenError({ host }))
      : Effect.succeed({
          host,
          token: Redacted.make(raw.trim()),
          source,
        } satisfies GongfengCredential);

  const lookupCached = Effect.fn("GongfengCredentials.lookup")(function* (
    host: string,
  ): Effect.fn.Return<GongfengCredential, GongfengCredentialUnavailableError> {
    const extra = yield* readExtraHosts;
    if (!isAllowedWithExtra(host, extra, environment)) {
      return yield* new GongfengHostDisallowedError({ host });
    }
    const envTok = environmentToken(host, environment);
    if (envTok !== null) {
      return yield* validateToken(host, envTok, "env");
    }
    const fileTok = yield* fromReviewLensFile(host);
    if (fileTok !== null) {
      return yield* validateToken(host, fileTok, "file");
    }
    return yield* new GongfengNotConfiguredError({ host });
  });

  const cache = yield* Cache.makeWith(lookupCached, {
    capacity: 16,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? TOKEN_TTL : MISSING_TTL),
  });

  return GongfengCredentials.of({
    get: Effect.fn("GongfengCredentials.get")(function* (host) {
      const normalized = normalizeHost(host);
      const extra = yield* readExtraHosts;
      if (!isAllowedWithExtra(normalized, extra, environment)) {
        return yield* new GongfengHostDisallowedError({ host: normalized });
      }
      const saved = yield* fromSettings(normalized, extra);
      if (saved !== null) {
        return yield* validateToken(normalized, saved, "settings");
      }
      return yield* Cache.get(cache, normalized);
    }),
    invalidate: Effect.fn("GongfengCredentials.invalidate")(function (host) {
      return Cache.invalidate(cache, normalizeHost(host));
    }),
    extraHosts: readExtraHosts,
    isAllowedHost: Effect.fn("GongfengCredentials.isAllowedHost")(function* (host) {
      const extra = yield* readExtraHosts;
      return isAllowedWithExtra(host, extra, environment);
    }),
  });
});

export const layer = Layer.effect(GongfengCredentials, make);
