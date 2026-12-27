import {
  requireSettingsSecretLiteral,
  type SettingsSecretUnresolvedError,
} from "@t3tools/contracts/settingsSecretValue";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { readSourceControlHostSettings } from "@t3tools/source-control-core/shared/definition";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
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

const TOKEN_TTL = Duration.minutes(5);
const MISSING_TTL = Duration.seconds(10);
/** Invalid header characters can throw errors that leak the token. */
const HEADER_SAFE = /^[\x21-\x7e]+$/u;

export type GongfengCredentialSource = "settings" | "env";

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
    return `No Tencent Gongfeng credential for ${this.host}: save an access token in Settings → Source control & issues, or set GONGFENG_TOKEN.`;
  }
}

export class GongfengInvalidTokenError extends Schema.TaggedError<GongfengInvalidTokenError>()(
  "GongfengInvalidTokenError",
  { host: Schema.String },
) {
  override get message(): string {
    return `The Tencent Gongfeng token for ${this.host} contains invalid HTTP header characters.`;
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

class GongfengInvalidHostError extends Schema.TaggedError<GongfengInvalidHostError>()(
  "GongfengInvalidHostError",
  {},
) {
  override get message(): string {
    return "GONGFENG_HOST must be an HTTPS origin or hostname with an optional port.";
  }
}

export type GongfengCredentialUnavailableError =
  | GongfengInvalidHostError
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
): { readonly authorization: string } | { readonly "private-token": string } | null {
  const trimmed = rawToken.trim();
  if (trimmed.length === 0) return null;
  if (/^bearer\s+/iu.test(trimmed)) {
    const value = trimmed.replace(/^bearer\s+/iu, "").trim();
    return HEADER_SAFE.test(value) ? { authorization: `Bearer ${value}` } : null;
  }
  if (/^oauth2:/iu.test(trimmed)) {
    const value = trimmed.slice("oauth2:".length).trim();
    return HEADER_SAFE.test(value) ? { authorization: `Bearer ${value}` } : null;
  }
  return HEADER_SAFE.test(trimmed) ? { "private-token": trimmed } : null;
}

/** @public */
export const make = Effect.gen(function* () {
  const sourceControlHost = yield* SourceControlHost.SourceControlHost;
  const environment = yield* HostProcess.Environment;
  const envHost =
    environment.GONGFENG_HOST === undefined
      ? GONGFENG_PUBLIC_HOST
      : normalizeGongfengHost(environment.GONGFENG_HOST);
  const isAllowed = (host: string, extra: ReadonlySet<string>) =>
    isDefaultGongfengHost(host) || extra.has(host) || host === envHost;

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

  const fromSettings = Effect.fn("GongfengCredentials.fromSettings")(function* (host: string) {
    if (host !== GONGFENG_PUBLIC_HOST) {
      return null;
    }
    const { saved, secretProviders } = yield* readSavedSettings;
    const literal = yield* requireSettingsSecretLiteral(saved.token, secretProviders);
    return literal.trim() || null;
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
    const envTok = environment.GONGFENG_TOKEN?.trim();
    if (envTok && envHost === null) {
      return yield* new GongfengInvalidHostError({});
    }
    if (envTok && host === envHost) {
      return yield* validateToken(host, envTok, "env");
    }
    return yield* new GongfengNotConfiguredError({ host });
  });

  const cache = yield* Cache.makeWith(lookupCached, {
    capacity: 16,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? TOKEN_TTL : MISSING_TTL),
  });

  return GongfengCredentials.of({
    get: Effect.fn("GongfengCredentials.get")(function* (host) {
      const normalized = normalizeGongfengHost(host);
      const extra = yield* readExtraHosts;
      if (normalized === null || !isAllowed(normalized, extra)) {
        return yield* new GongfengHostDisallowedError({ host });
      }
      const saved = yield* fromSettings(normalized);
      if (saved !== null) {
        return yield* validateToken(normalized, saved, "settings");
      }
      return yield* Cache.get(cache, normalized);
    }),
    invalidate: Effect.fn("GongfengCredentials.invalidate")(function (host) {
      return Cache.invalidate(cache, normalizeGongfengHost(host) ?? host);
    }),
    extraHosts: readExtraHosts,
    isAllowedHost: Effect.fn("GongfengCredentials.isAllowedHost")(function* (host) {
      const extra = yield* readExtraHosts;
      const normalized = normalizeGongfengHost(host);
      return normalized !== null && isAllowed(normalized, extra);
    }),
  });
});

export const layer = Layer.effect(GongfengCredentials, make);
