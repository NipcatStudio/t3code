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
import * as Semaphore from "effect/Semaphore";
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
const RecordV1 = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  handoffId: Schema.String,
  revision: Schema.Int,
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
  const lock = yield* Semaphore.make(1);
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
    return row;
  });
  const save = Effect.fn("OrcaHandoff.save")(function* (row: HandoffRecordV1) {
    const previous = yield* latest(row.sourceRef.threadId);
    if ((previous?.revision ?? 0) !== row.revision)
      return yield* handoffError("Stale handoff revision. Refresh before retrying.");
    const next = {
      ...row,
      revision: row.revision + 1,
      updatedAt: DateTime.formatIso(yield* DateTime.now),
    };
    yield* atomic("records", row.handoffId, next);
    return next;
  }, lock.withPermits(1));
  const originalSnapshot = Effect.fn("OrcaHandoff.original")(function* (row: HandoffRecordV1) {
    const original = yield* decodeSnapshot(
      yield* fs.readFileString(file("snapshots", row.snapshotId)),
    );
    if (digest(original) !== row.snapshotDigest)
      return yield* handoffError("Handoff snapshot identity mismatch.");
    return original;
  });
  const prepare = Effect.fn("OrcaHandoff.prepare")(function* (
    threadId: ThreadId,
    prior: HandoffRecordV1 | null,
    snapshot: HandoffSnapshotV1 | null,
  ) {
    const retry = prior?.phase === "RECONCILING" || prior?.phase === "PREPARING";
    if (
      prior &&
      (retry ||
        (snapshot &&
          ["SUBMITTED", "ORCA_ACKNOWLEDGED", "ORCA_ACTIVE"].includes(prior.phase) &&
          prior.operationDigest === materialDigest(snapshot)))
    ) {
      if (prior.sourceRef.threadId !== threadId)
        return yield* handoffError("Invalid source thread.");
      const original = yield* originalSnapshot(prior);
      const record = yield* save({ ...prior, phase: "PREPARING", failureCode: null });
      return { record, snapshot: original, retry };
    }
    if (!snapshot || snapshot.sourceRef.threadId !== threadId)
      return yield* handoffError("Missing handoff snapshot.");
    const operationId = yield* random.uuidV4();
    const snapshotId = yield* random.uuidV4();
    yield* atomic("snapshots", snapshotId, snapshot);
    const record = yield* save({
      schemaVersion: 1,
      handoffId: digest(threadId),
      revision: prior?.revision ?? 0,
      sourceRef: snapshot.sourceRef,
      targetRef: snapshot.targetRef,
      itemUid: prior?.confirmed?.itemUid ?? null,
      itemNumber: prior?.itemNumber ?? null,
      snapshotId,
      snapshotDigest: digest(snapshot),
      authority: "T3",
      exclusiveWriteAvailable: false,
      partialSnapshot:
        !snapshot.git.isGit ||
        snapshot.git.dirty ||
        snapshot.git.repositories.some(
          (repo) => repo.dirty || !repo.initialized || repo.metadataMismatch,
        ),
      phase: "PREPARING",
      operationId,
      requestKey: "t3:" + operationId,
      operationDigest: materialDigest(snapshot),
      itemVersion: prior?.itemVersion ?? null,
      lastEventId: prior?.lastEventId ?? null,
      failureCode: null,
      timingsMs: {},
      updatedAt: "",
      confirmed: prior?.confirmed ?? null,
    });
    return { record, snapshot, retry: false };
  });
  return { latest, prepare, save, originalSnapshot };
});
