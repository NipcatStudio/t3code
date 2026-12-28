import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { makeStore } from "./OrcaHandoffStore.ts";
import { writerFacts, type HandoffSnapshotV1 } from "./OrcaHandoffSnapshot.ts";

const threadId = ThreadId.make("thread:1");
const snapshot: HandoffSnapshotV1 = {
  schemaVersion: 1,
  snapshotCoverage: {
    patchIncludesTrackedBinary: false,
    untrackedContentIncluded: false,
    indexBoundaryPreserved: false,
    submodulesCovered: false,
    omissions: [],
  },
  sourceRef: { threadId, projectId: ProjectId.make("project") },
  targetRef: { botId: "bot", botName: "bot", laneId: null, laneName: null, laneSlug: null },
  note: "first",
  thread: {
    threadId,
    title: "original",
    worktreePath: null,
    providerInstanceId: ProviderInstanceId.make("example"),
    model: "test",
    itemCount: 1,
  },
  workspacePath: "/test",
  messages: [],
  boundary: 0,
  originPrompt: "goal",
  plans: [],
  issues: [],
  pullRequests: [],
  constraints: [],
  git: {
    isGit: false,
    worktreeKind: "non-git",
    worktreePath: "/test",
    branch: null,
    headSha: null,
    headShort: null,
    dirty: false,
    stagedCount: 0,
    unstagedCount: 0,
    dirtyCount: 0,
    dirtyFiles: [],
    untrackedCount: 0,
    repositories: [],
    patchDigest: null,
  },
  repositories: [],
  resourceClaims: [],
  ...writerFacts(
    { runs: [], runtimeRequests: [] },
    { status: "idle", activeRunId: null, pendingBackgroundTasks: [], pendingRuntimeRequest: null },
  ),
};

it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("operation log", (it) => {
  it.effect(
    "persists PREPARING before dispatch, rejects stale completions and resumes identical input after restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const dir = yield* fs.makeTempDirectoryScoped();
        const store = yield* makeStore(dir);
        const { record } = yield* store.prepare(threadId, null, snapshot);
        expect((yield* store.latest(threadId))?.phase).toBe("PREPARING");
        const pending = yield* store.save({
          ...record,
          phase: "RECONCILING",
          failureCode: "OUTCOME_UNKNOWN",
        });
        expect(yield* Effect.isFailure(store.save(record))).toBe(true);
        const reopened = yield* makeStore(dir);
        const again = yield* reopened.prepare(threadId, yield* reopened.latest(threadId), {
          ...snapshot,
          note: "ignore replacement",
        });
        expect(again.retry).toBe(true);
        expect(again.snapshot).toEqual(snapshot);
        expect(again.record.requestKey).toBe(pending.requestKey);
        expect(again.record.operationId).toBe(record.operationId);
        const done = yield* reopened.save({ ...again.record, phase: "SUBMITTED" });
        const next = yield* reopened.prepare(threadId, done, { ...snapshot, note: "new context" });
        expect(next.record.requestKey).not.toBe(done.requestKey);
        expect(next.record.snapshotId).not.toBe(done.snapshotId);
      }),
  );
  it.effect("rejects corrupted snapshots and retains the original request for reconciliation", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const store = yield* makeStore(dir);
      const { record } = yield* store.prepare(threadId, null, snapshot);
      yield* fs.writeFileString(
        path.join(dir, "orca-handoff", "snapshots", record.snapshotId + ".json"),
        "{}",
      );
      expect(yield* Effect.isFailure(store.prepare(threadId, record, null))).toBe(true);
      expect((yield* store.latest(threadId))?.requestKey).toBe(record.requestKey);
    }),
  );
});
