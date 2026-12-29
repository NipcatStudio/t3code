import type { MagpieUsage } from "@t3tools/contracts/providerUsageLimits";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

const localCatalog = Schema.is(Schema.Struct({ model_catalog_json: Schema.String }));

export function isLocalMagpie(endpoint: string | undefined, config: unknown) {
  if (!endpoint || !localCatalog(config)) return false;
  const url = URL.parse(endpoint);
  return (
    !!url &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    /(?:^|[/\\])magpie-(?:desktop-)?models\.json$/i.test(config.model_catalog_json)
  );
}

const balanceHistory = Schema.is(
  Schema.Struct({
    "crs|gpt": Schema.Array(Schema.Struct({ at: Schema.String, amount: Schema.Finite })),
  }),
);

function json(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

export function crsBalance(text: string) {
  const history = json(text);
  if (!balanceHistory(history)) return undefined;
  // Magpie's gpt and ds keys can report the same wallet.
  const last = history["crs|gpt"].at(-1);
  if (!last || !Number.isFinite(Date.parse(last.at))) return undefined;
  return { usd: last.amount, at: DateTime.formatIso(DateTime.makeUnsafe(Date.parse(last.at))) };
}

const isRequest = Schema.is(
  Schema.Struct({
    agent: Schema.Literal("codex"),
    t: Schema.String,
    status: Schema.Number,
    provider: Schema.String,
    native_session: Schema.optional(Schema.String),
    session: Schema.optional(Schema.String),
    in: Schema.optional(Schema.Number),
    out: Schema.optional(Schema.Number),
    cache_read: Schema.optional(Schema.Number),
    cache_write: Schema.optional(Schema.Number),
  }),
);

export function summarizeMagpie(
  text: string,
  since: number,
  truncated: boolean,
  threadId?: string,
): Pick<MagpieUsage, "latest" | "today"> {
  let requests = 0;
  let tokens = 0;
  let partial = truncated;
  let latest: MagpieUsage["latest"];
  let latestAt = -Infinity;
  for (const line of text.split("\n")) {
    if (threadId && !line.includes(threadId)) continue;
    const row = json(line);
    if (!isRequest(row) || (threadId && (row.native_session ?? row.session) !== threadId)) continue;
    const at = Date.parse(row.t);
    if (!Number.isFinite(at)) continue;
    if (at < since) {
      partial = false;
      continue;
    }
    if (row.status < 200 || row.status >= 300) continue;
    if (at >= latestAt) {
      latestAt = at;
      const route =
        row.provider === "codex"
          ? "ChatGPT"
          : row.provider === "crs"
            ? "CRS"
            : row.provider === "crs-video"
              ? "CRS-Video"
              : undefined;
      latest = route ? { route, at: DateTime.formatIso(DateTime.makeUnsafe(at)) } : undefined;
    }
    if (row.provider !== "crs" && row.provider !== "crs-video") continue;
    requests++;
    for (const n of [row.in, row.out, row.cache_read, row.cache_write]) {
      if (n !== undefined && Number.isSafeInteger(n) && n > 0) tokens += n;
    }
  }
  return { latest, today: { requests, tokens, partial } };
}

const readTail = Effect.fn("MagpieUsage.readTail")(
  function* (name: string, limit: number) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const file = yield* fs.open(path.join(home, ".config", "magpie", name));
    const { size } = yield* file.stat;
    const offset = size > BigInt(limit) ? size - BigInt(limit) : 0n;
    const bytes = yield* file.readAlloc(limit, { position: offset });
    const text = Option.isSome(bytes) ? new TextDecoder().decode(bytes.value) : "";
    return { text: offset ? text.slice(text.indexOf("\n") + 1) : text, truncated: offset > 0n };
  },
  Effect.scoped,
  Effect.orElseSucceed(() => undefined),
);

export const readMagpieUsage = Effect.fn("MagpieUsage.read")(function* () {
  const now = yield* DateTime.now;
  const midnight = DateTime.toEpochMillis(
    DateTime.startOf(DateTime.setZone(now, DateTime.zoneMakeLocal()), "day"),
  );
  const wallet = yield* readTail("balance-history.json", 1024 * 1024);
  const log = yield* readTail("usage.jsonl", 8 * 1024 * 1024);
  return {
    balance: wallet && !wallet.truncated ? crsBalance(wallet.text) : undefined,
    ...(log ? summarizeMagpie(log.text, midnight, log.truncated) : {}),
  } satisfies MagpieUsage;
});

export const readMagpieRoute = Effect.fn("MagpieUsage.readRoute")(function* (
  threadId: string,
  since: number,
) {
  const log = yield* readTail("usage.jsonl", 128 * 1024);
  return log && summarizeMagpie(log.text, since, log.truncated, threadId).latest?.route;
});
