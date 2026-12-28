import {
  OrcaHandoffEvent,
  OrcaHandoffGitDelta,
  OrcaHandoffPhase,
  OrcaReturnBrief,
} from "@t3tools/contracts/environmentHttp";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { lock } from "proper-lockfile";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { handoffError, encodeJson, digest, type HandoffSnapshotV1 } from "./OrcaHandoffSnapshot.ts";

const Target = Schema.Struct({
  botId: Schema.String,
  botName: Schema.String,
  laneId: Schema.NullOr(Schema.String),
  laneName: Schema.NullOr(Schema.String),
  laneSlug: Schema.NullOr(Schema.String),
});
const Confirmation = Schema.Struct({
  itemUid: Schema.String,
  sourceId: Schema.String,
  botId: Schema.String,
  laneId: Schema.NullOr(Schema.String),
  operationDigest: Schema.String,
  requestKey: Schema.String,
  lastEventId: Schema.NullOr(Schema.Number),
});
const SnapshotRef = Schema.Struct({
  snapshotId: Schema.String,
  snapshotDigest: Schema.String,
  operationId: Schema.String,
  requestKey: Schema.String,
  materialDigest: Schema.String,
  target: Target,
  workspacePath: Schema.String,
  worktreePath: Schema.String,
  branch: Schema.NullOr(Schema.String),
  headSha: Schema.NullOr(Schema.String),
  partialSnapshot: Schema.Boolean,
});
const LastConfirmed = Schema.Struct({
  ...SnapshotRef.fields,
  itemUid: Schema.String,
  itemNumber: Schema.Int,
  itemVersion: Schema.NullOr(Schema.Int),
  lastEventId: Schema.NullOr(Schema.Int),
});
export const PreparedWrite = Schema.Struct({
  writeMethod: Schema.Literals(["submit_intake", "post_comment"]),
  expectedVersion: Schema.NullOr(Schema.Int),
  payload: Schema.Record(Schema.String, Schema.Unknown),
});
const PendingOperation = Schema.Struct({
  ...SnapshotRef.fields,
  note: Schema.String,
  stage: Schema.Literals(["prepared", "sent_unknown", "failed"]),
  writeMethod: Schema.NullOr(PreparedWrite.fields.writeMethod),
  expectedVersion: Schema.NullOr(Schema.Int),
  preparedWrite: Schema.optionalKey(PreparedWrite),
});
const legacySource = Schema.decodeUnknownEffect(
  Schema.Struct({
    workspacePath: Schema.String,
    note: Schema.String,
    git: Schema.Struct({
      worktreePath: Schema.String,
      branch: Schema.NullOr(Schema.String),
      headSha: Schema.NullOr(Schema.String),
    }),
  }),
);
const RecordV1 = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  handoffId: Schema.String,
  revision: Schema.Int,
  operationRevision: Schema.optionalKey(Schema.Int),
  pendingOperation: Schema.optionalKey(Schema.NullOr(PendingOperation)),
  lastConfirmed: Schema.optionalKey(Schema.NullOr(LastConfirmed)),
  lastAttemptError: Schema.optionalKey(Schema.NullOr(Schema.String)),
  sourceRef: Schema.Struct({ threadId: Schema.String, projectId: Schema.String }),
  targetRef: Target,
  itemUid: Schema.NullOr(Schema.String),
  itemNumber: Schema.NullOr(Schema.Number),
  snapshotId: Schema.String,
  snapshotDigest: Schema.String,
  authority: Schema.Literal("T3"),
  phase: OrcaHandoffPhase,
  itemStatus: Schema.optionalKey(Schema.String),
  lastObservedAt: Schema.optionalKey(Schema.String),
  offline: Schema.optionalKey(Schema.Boolean),
  ackVerified: Schema.optionalKey(Schema.Boolean),
  ackEventId: Schema.optionalKey(Schema.NullOr(Schema.Int)),
  needsYou: Schema.optionalKey(Schema.Boolean),
  latestEvents: Schema.optionalKey(Schema.Array(OrcaHandoffEvent)),
  botSummary: Schema.optionalKey(Schema.NullOr(Schema.String)),
  git: Schema.optionalKey(Schema.NullOr(OrcaHandoffGitDelta)),
  partialSnapshot: Schema.optionalKey(Schema.Boolean),
  returnRequestKey: Schema.optionalKey(Schema.String),
  returnBrief: Schema.optionalKey(OrcaReturnBrief),
  returnThreadId: Schema.optionalKey(ThreadId),
  exclusiveWriteAvailable: Schema.optionalKey(Schema.Literal(false)),
  operationId: Schema.String,
  requestKey: Schema.String,
  operationDigest: Schema.String,
  itemVersion: Schema.NullOr(Schema.Number),
  lastEventId: Schema.NullOr(Schema.Number),
  failureCode: Schema.NullOr(Schema.String),
  timingsMs: Schema.Record(Schema.String, Schema.Number),
  updatedAt: Schema.String,
  confirmed: Schema.NullOr(Confirmation),
});
export type HandoffRecordV1 = typeof RecordV1.Type;
export function hasPending(row: HandoffRecordV1 | null) {
  return !!row?.pendingOperation && row.pendingOperation.stage !== "failed";
}
export function alreadyConfirmed(row: HandoffRecordV1 | null, snapshot: HandoffSnapshotV1) {
  const base = row?.lastConfirmed;
  return (
    !!base &&
    !hasPending(row) &&
    base.target.botId === snapshot.targetRef.botId &&
    base.target.laneId === snapshot.targetRef.laneId &&
    base.materialDigest === materialDigest(snapshot)
  );
}
const decodeRecord = Schema.decodeUnknownEffect(Schema.fromJsonString(RecordV1));
const decodeSnapshot = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

export function materialDigest(snapshot: HandoffSnapshotV1) {
  const {
    sourceRef,
    workspacePath,
    originPrompt,
    constraints,
    messages,
    issues,
    pullRequests,
    plans,
    git,
    note,
    targetRef,
    resourceClaims,
  } = snapshot;
  return digest({
    sourceRef,
    workspacePath,
    originPrompt,
    constraints,
    messages,
    issues,
    pullRequests,
    plans,
    git,
    note,
    botId: targetRef.botId,
    laneId: targetRef.laneId,
    resourceClaims,
  });
}

export const makeStore = Effect.fn("OrcaHandoff.store")(function* (stateDir: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  const root = path.join(stateDir, "orca-handoff");
  const file = (kind: "snapshots" | "records", id: string) => path.join(root, kind, id + ".json");
  const atomic = Effect.fnUntraced(function* (
    kind: "snapshots" | "records",
    id: string,
    data: unknown,
  ) {
    const dest = file(kind, id);
    const directory = path.dirname(dest);
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    const dataJson = yield* encodeJson(data);
    const tmp = yield* fs.makeTempFile({ directory });
    yield* fs
      .writeFileString(tmp, dataJson, { mode: 0o600 })
      .pipe(
        Effect.andThen(kind === "snapshots" ? fs.link(tmp, dest) : fs.rename(tmp, dest)),
        Effect.ensuring(fs.remove(tmp, { force: true }).pipe(Effect.ignore)),
      );
  });
  const originalSnapshot = Effect.fn("OrcaHandoff.original")(function* (row: HandoffRecordV1) {
    if (!/^[\da-f-]{36}$/.test(row.snapshotId))
      return yield* handoffError("Invalid snapshot identity.");
    const original = yield* decodeSnapshot(
      yield* fs.readFileString(file("snapshots", row.snapshotId)),
    );
    if (digest(original) !== row.snapshotDigest)
      return yield* handoffError("Handoff snapshot identity mismatch.");
    return original;
  });
  const withLock = Effect.fn("OrcaHandoff.withLock")(function* <A, E>(
    id: string,
    kind: "record" | "operation",
    effect: Effect.Effect<A, E>,
  ) {
    const dir = path.join(root, "locks");
    yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
    return yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => lock(path.join(dir, id + "." + kind), { realpath: false, stale: 30000 }),
        catch: () => handoffError("Handoff is busy. Refresh before retrying."),
      }),
      () => effect,
      (release) => Effect.promise(() => release().catch(() => undefined)),
    );
  });
  function exclusive<A, E>(threadId: string, action: Effect.Effect<A, E>) {
    return withLock(digest(threadId), "operation", action);
  }
  const latest = Effect.fn("OrcaHandoff.latest")(function* (threadId: string) {
    const id = digest(threadId);
    const dest = file("records", id);
    if (!(yield* fs.exists(dest))) return null;
    const row = yield* decodeRecord(yield* fs.readFileString(dest));
    if (
      row.sourceRef.threadId !== threadId ||
      row.handoffId !== id ||
      !/^[\da-f-]{36}$/.test(row.snapshotId)
    )
      return yield* handoffError("Invalid handoff identity.");
    if (row.operationRevision !== undefined) return row;
    // Old records only identify a confirmed snapshot when its operation still matches.
    const saved = yield* legacySource(yield* originalSnapshot(row));
    const ref = {
      snapshotId: row.snapshotId,
      snapshotDigest: row.snapshotDigest,
      operationId: row.operationId,
      requestKey: row.requestKey,
      materialDigest: row.operationDigest,
      target: row.targetRef,
      workspacePath: saved.workspacePath,
      worktreePath: saved.git.worktreePath,
      branch: saved.git.branch,
      headSha: saved.git.headSha,
      partialSnapshot: row.partialSnapshot ?? true,
    };
    const frozen =
      row.confirmed?.requestKey === row.requestKey &&
      row.confirmed.operationDigest === row.operationDigest &&
      row.itemUid === row.confirmed.itemUid &&
      row.itemNumber !== null
        ? {
            ...ref,
            itemUid: row.itemUid,
            itemNumber: row.itemNumber,
            itemVersion: row.itemVersion,
            lastEventId: row.confirmed.lastEventId,
          }
        : null;
    const pending = row.phase === "PREPARING" || row.phase === "RECONCILING";
    return {
      ...row,
      operationRevision: row.revision,
      lastConfirmed: frozen,
      ...(row.confirmed && !frozen ? { lastAttemptError: "confirmed_baseline_unavailable" } : {}),
      pendingOperation: pending
        ? {
            ...ref,
            note: saved.note,
            stage: "sent_unknown" as const,
            writeMethod: null,
            expectedVersion: null,
          }
        : null,
    } satisfies HandoffRecordV1;
  });
  const saveUnlocked = Effect.fn("OrcaHandoff.save")(function* (
    row: HandoffRecordV1,
    cacheOnly = false,
  ) {
    const previous = yield* latest(row.sourceRef.threadId);
    if (
      digest(row.sourceRef.threadId) !== row.handoffId ||
      (previous?.revision ?? 0) !== row.revision
    )
      return yield* handoffError("Stale handoff revision. Refresh before retrying.");
    const pending = row.pendingOperation;
    const success =
      !cacheOnly &&
      row.phase === "SUBMITTED" &&
      pending &&
      pending.stage !== "failed" &&
      row.confirmed?.operationDigest === pending.materialDigest &&
      row.confirmed.requestKey === pending.requestKey &&
      row.confirmed.itemUid === row.itemUid &&
      row.confirmed.botId === pending.target.botId &&
      row.confirmed.laneId === pending.target.laneId &&
      row.itemUid &&
      row.itemNumber;
    const next: HandoffRecordV1 = {
      ...row,
      revision: row.revision + 1,
      operationRevision: (previous?.operationRevision ?? 0) + (cacheOnly ? 0 : 1),
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    if (success && pending && row.itemUid && row.itemNumber) {
      const {
        stage: _stage,
        note: _note,
        writeMethod: _method,
        expectedVersion: _version,
        preparedWrite: _plan,
        ...ref
      } = pending;
      const frozen = {
        ...ref,
        itemUid: row.itemUid,
        itemNumber: row.itemNumber,
        itemVersion: row.itemVersion,
        lastEventId: row.lastEventId,
      };
      const {
        ackEventId: _ack,
        ackVerified: _verified,
        itemStatus: _status,
        lastObservedAt: _at,
        needsYou: _needs,
        latestEvents: _events,
        botSummary: _summary,
        git: _git,
        offline: _offline,
        ...fresh
      } = next;
      const completed: HandoffRecordV1 = {
        ...fresh,
        lastConfirmed: frozen,
        pendingOperation: null,
        lastAttemptError: null,
      };
      yield* atomic("records", row.handoffId, completed);
      return completed;
    }
    yield* atomic("records", row.handoffId, next);
    return next;
  });
  const save = (row: HandoffRecordV1, cacheOnly = false) =>
    withLock(row.handoffId, "record", saveUnlocked(row, cacheOnly));
  const prepare = Effect.fn("OrcaHandoff.prepare")(function* (
    threadId: ThreadId,
    prior: HandoffRecordV1 | null,
    snapshot: HandoffSnapshotV1 | null,
  ) {
    const retry = hasPending(prior);
    if (prior && retry) {
      if (prior.sourceRef.threadId !== threadId)
        return yield* handoffError("Invalid source thread.");
      if (snapshot && materialDigest(snapshot) !== prior.pendingOperation?.materialDigest)
        return yield* handoffError("Cannot replace a pending handoff.");
      const pending = prior.pendingOperation;
      if (
        !pending ||
        pending.snapshotId !== prior.snapshotId ||
        pending.snapshotDigest !== prior.snapshotDigest ||
        pending.operationId !== prior.operationId ||
        pending.requestKey !== prior.requestKey ||
        pending.materialDigest !== prior.operationDigest ||
        pending.target.botId !== prior.targetRef.botId ||
        pending.target.laneId !== prior.targetRef.laneId
      )
        return yield* handoffError("Pending operation identity mismatch.");
      const original = yield* originalSnapshot(prior);
      const record = yield* save({ ...prior, phase: "PREPARING", failureCode: null });
      return { record, snapshot: original, retry };
    }
    if (!snapshot || snapshot.sourceRef.threadId !== threadId)
      return yield* handoffError("Missing handoff snapshot.");
    const operationId = yield* random.uuidV4();
    const snapshotId = yield* random.uuidV4();
    yield* atomic("snapshots", snapshotId, snapshot);
    const partialSnapshot =
      !snapshot.git.isGit ||
      snapshot.git.dirty ||
      snapshot.git.repositories.some(
        (repo) => repo.dirty || !repo.initialized || repo.metadataMismatch,
      );
    const snapshotDigest = digest(snapshot);
    const operationDigest = materialDigest(snapshot);
    const record = yield* save({
      ...prior,
      lastConfirmed: prior?.lastConfirmed ?? null,
      pendingOperation: {
        stage: "prepared",
        operationId,
        requestKey: "t3:" + operationId,
        snapshotId,
        snapshotDigest,
        materialDigest: operationDigest,
        note: snapshot.note,
        target: snapshot.targetRef,
        writeMethod: null,
        expectedVersion: null,
        workspacePath: snapshot.workspacePath,
        worktreePath: snapshot.git.worktreePath,
        branch: snapshot.git.branch,
        headSha: snapshot.git.headSha,
        partialSnapshot,
      },
      schemaVersion: 1,
      handoffId: digest(threadId),
      revision: prior?.revision ?? 0,
      sourceRef: snapshot.sourceRef,
      targetRef: snapshot.targetRef,
      itemUid: prior?.confirmed?.itemUid ?? null,
      itemNumber: prior?.itemNumber ?? null,
      snapshotId,
      snapshotDigest,
      authority: "T3",
      exclusiveWriteAvailable: false,
      partialSnapshot,
      phase: "PREPARING",
      operationId,
      requestKey: "t3:" + operationId,
      operationDigest,
      itemVersion: prior?.itemVersion ?? null,
      lastEventId: prior?.lastEventId ?? null,
      failureCode: null,
      timingsMs: {},
      updatedAt: "",
      confirmed: prior?.confirmed ?? null,
    });
    return { record, snapshot, retry: false };
  });
  const abandon = Effect.fn("OrcaHandoff.abandon")(function* (
    threadId: ThreadId,
    revision: number,
  ) {
    const row = yield* latest(threadId);
    if (
      !row ||
      revision !== row.operationRevision ||
      row.returnThreadId ||
      row.returnBrief ||
      (!row.returnRequestKey && !hasPending(row))
    )
      return yield* handoffError("No matching pending operation.");
    const { returnRequestKey: _key, ...rest } = row;
    const base = row.lastConfirmed;
    return yield* save({
      ...rest,
      pendingOperation: null,
      phase: base ? "SUBMITTED" : "BLOCKED",
      failureCode: "abandoned",
      lastAttemptError: "abandoned",
      ...(base
        ? {
            snapshotId: base.snapshotId,
            snapshotDigest: base.snapshotDigest,
            operationId: base.operationId,
            requestKey: base.requestKey,
            operationDigest: base.materialDigest,
            targetRef: base.target,
            itemUid: base.itemUid,
            itemNumber: base.itemNumber,
          }
        : {}),
    });
  });
  return { latest, prepare, save, originalSnapshot, exclusive, abandon };
});
