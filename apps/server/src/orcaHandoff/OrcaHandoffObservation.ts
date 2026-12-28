import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  OrcaHandoffEvent,
  OrcaHandoffGitDelta,
  type OrcaHandoffStatusResponse,
  type OrcaReturnBrief,
} from "@t3tools/contracts/environmentHttp";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { handoffError } from "./OrcaHandoffSnapshot.ts";
import type { HandoffRecordV1, makeStore } from "./OrcaHandoffStore.ts";

const decodeSource = Schema.decodeUnknownEffect(
  Schema.Struct({
    git: Schema.Struct({ worktreePath: Schema.String, headSha: Schema.NullOr(Schema.String) }),
  }),
);
const decodeObservation = Schema.decodeUnknownEffect(
  Schema.Struct({
    ok: Schema.Literal(true),
    botId: Schema.String,
    itemUid: Schema.String,
    itemNumber: Schema.Int,
    itemVersion: Schema.Int,
    lastEventId: Schema.Int,
    itemStatus: Schema.String,
    needsYou: Schema.Boolean,
    ackVerified: Schema.Boolean,
    ackEventId: Schema.NullOr(Schema.Int),
    latestEvents: Schema.Array(OrcaHandoffEvent),
    botSummary: Schema.NullOr(Schema.String),
    git: Schema.NullOr(OrcaHandoffGitDelta),
    returnRequest: Schema.optionalKey(Schema.Literals(["sent", "read_only"])),
  }),
);
export function statusView(
  row: HandoffRecordV1 | null,
  files: boolean,
  operate = true,
): OrcaHandoffStatusResponse {
  if (!row) return { handedOff: false };
  const confirmed = row.lastConfirmed;
  const target = confirmed?.target ?? row.targetRef;
  return {
    handedOff: true,
    phase: row.phase,
    revision: row.operationRevision ?? row.revision,
    botName: target.botName,
    lane: target.laneName ?? target.laneSlug,
    itemNumber: confirmed?.itemNumber ?? null,
    itemStatus: row.itemStatus ?? null,
    failureCode:
      !confirmed && row.confirmed
        ? "confirmed_baseline_unavailable"
        : (row.failureCode ?? row.lastAttemptError ?? null),
    ackVerified: row.ackVerified ?? false,
    needsYou: row.needsYou ?? false,
    offline: row.offline ?? false,
    lastObservedAt: row.lastObservedAt ?? null,
    latestEvents: operate
      ? (row.latestEvents ?? [])
      : (row.latestEvents ?? []).map((e) => ({ ...e, text: "" })),
    botSummary: operate ? (row.botSummary ?? null) : null,
    git: files && row.git ? { ...row.git, commits: operate ? row.git.commits : [] } : null,
    partialSnapshot: confirmed?.partialSnapshot ?? true,
    returnBrief: operate && files && row.returnThreadId ? (row.returnBrief ?? null) : null,
    returnRequested: !!row.returnRequestKey,
    returnThreadId: row.returnThreadId ?? null,
    exclusiveWriteAvailable: false,
  };
}

export type Store = Effect.Success<ReturnType<typeof makeStore>>;
type Command = "inspect-item" | "request-return";
export function makeObservation<E>(
  store: Store,
  call: (command: Command, input: unknown) => Effect.Effect<Record<string, unknown>, E>,
) {
  const source = Effect.fn("OrcaHandoff.source")(function* (row: HandoffRecordV1) {
    const base = row.lastConfirmed;
    if (!base) return yield* handoffError("Missing confirmed handoff.");
    const { git } = yield* decodeSource(
      yield* store.originalSnapshot({
        ...row,
        snapshotId: base.snapshotId,
        snapshotDigest: base.snapshotDigest,
      }),
    );
    if (git.headSha !== base.headSha || git.worktreePath !== base.worktreePath)
      return yield* handoffError("Confirmed baseline mismatch.");
    return git;
  });
  const observe = Effect.fn("OrcaHandoff.observe")(function* (
    row: HandoffRecordV1,
    command: Command,
    files: boolean,
    preflight = false,
    firstReturn = false,
  ) {
    const confirmed = row.lastConfirmed;
    if (!confirmed) return yield* handoffError("Missing confirmed handoff.");
    const started = yield* Clock.currentTimeMillis;
    const git = files ? yield* source(row) : null;
    const raw = yield* call(command, {
      botId: confirmed.target.botId,
      laneId: confirmed.target.laneId,
      itemUid: confirmed.itemUid,
      itemNumber: confirmed.itemNumber,
      handoffId: row.handoffId,
      operationId: confirmed.operationId,
      snapshotDigest: confirmed.snapshotDigest,
      minVersion: row.itemVersion,
      minEventId: row.lastEventId,
      submittedEventId: confirmed.lastEventId ?? null,
      ...(git ? { worktree: git.worktreePath, baseHead: git.headSha } : {}),
      ...(command === "request-return"
        ? { requestKey: row.returnRequestKey, requireBaseline: true }
        : {}),
    }).pipe(Effect.orElseSucceed(() => ({ offline: true }) as Record<string, unknown>));
    const timingsMs = { ...row.timingsMs, [command]: (yield* Clock.currentTimeMillis) - started };
    if (preflight && raw.offline === true)
      return yield* handoffError("Orca is offline. Cannot verify return baseline.");
    if (raw.offline === true && !(firstReturn && raw.writeAttempted === false))
      return yield* store.save({ ...row, offline: true, timingsMs }, true);
    if (
      firstReturn &&
      command === "request-return" &&
      raw.writeAttempted === false &&
      raw.ok === false
    ) {
      const { returnRequestKey: _key, ...rest } = row;
      yield* store.save({ ...rest, lastAttemptError: "return_preflight_failed", timingsMs });
    }
    if (raw.ok === false)
      return yield* handoffError(
        "Orca observation or Git baseline could not be verified. Refresh the item before retrying.",
      );
    const result = yield* decodeObservation(raw);
    if (
      result.botId !== confirmed.target.botId ||
      result.itemUid !== confirmed.itemUid ||
      result.itemNumber !== confirmed.itemNumber ||
      result.itemVersion < (row.itemVersion ?? 0) ||
      result.lastEventId < (row.lastEventId ?? 0)
    )
      return yield* handoffError("Stale or mismatched Orca observation.");
    const ackEventId =
      result.ackVerified &&
      result.ackEventId !== null &&
      result.ackEventId > (confirmed.lastEventId ?? 0) &&
      result.ackEventId <= result.lastEventId
        ? result.ackEventId
        : (row.ackEventId ?? null);
    const phase =
      ackEventId !== null && ["SUBMITTED", "ORCA_ACTIVE", "ORCA_ACKNOWLEDGED"].includes(row.phase)
        ? result.itemStatus === "working"
          ? "ORCA_ACTIVE"
          : "ORCA_ACKNOWLEDGED"
        : row.phase;
    const next: HandoffRecordV1 = {
      ...row,
      phase,
      itemStatus: result.itemStatus,
      itemVersion: result.itemVersion,
      lastEventId: result.lastEventId,
      ackVerified: ackEventId !== null,
      ackEventId,
      needsYou: result.needsYou,
      latestEvents: result.latestEvents,
      botSummary: result.botSummary,
      ...(files ? { git: result.git } : {}),
      lastObservedAt: DateTime.formatIso(yield* DateTime.now),
      offline: false,
      timingsMs,
    };
    if (preflight) {
      if (
        !result.git ||
        result.git.commitCount === null ||
        !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.git.head)
      )
        return yield* handoffError("No verified Git baseline for isolated return.");
      return next;
    }
    if (command === "inspect-item") return yield* store.save(next, true);
    if (
      !result.returnRequest ||
      !result.git ||
      result.git.commitCount === null ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(result.git.head)
    )
      return yield* handoffError("No verified Git baseline for an isolated return.");
    const returnBrief: typeof OrcaReturnBrief.Type = {
      itemNumber: result.itemNumber,
      itemStatus: result.itemStatus,
      baseline: result.git.head,
      latestComment:
        result.latestEvents.findLast(
          (event) =>
            event.kind === "commented" && event.text && !event.text.startsWith("[验收规格]"),
        )?.text ?? null,
      botSummary: result.botSummary,
      needsYou: result.needsYou,
      dirtyCount: result.git.dirtyCount,
      returnRequest: result.returnRequest,
      originalWorktreePreserved: true,
      orcaMayStillBeRunning: true,
    };
    return yield* store.save({
      ...next,
      failureCode: null,
      lastAttemptError: null,
      phase: "RETURN_READY",
      returnBrief,
      exclusiveWriteAvailable: false,
    });
  });
  const status = Effect.fn("OrcaHandoff.status")(function* (
    input: { threadId: ThreadId; refresh?: boolean },
    files: boolean,
    operate = true,
  ) {
    const row = yield* store.latest(input.threadId);
    if (!input.refresh || !row?.lastConfirmed) return statusView(row, files, operate);
    return statusView(yield* observe(row, "inspect-item", files), files, operate);
  });
  return { status, source, observe };
}
