import type { VcsCreateWorktreeInput } from "@t3tools/contracts/git";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makeDelivery, receiptUpdate } from "./http.ts";
import { makeObservation } from "./OrcaHandoffObservation.ts";
import { makeReturn, makeIsolation } from "./OrcaHandoffReturn.ts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { alreadyConfirmed, makeStore } from "./OrcaHandoffStore.ts";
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
        expect(
          yield* Effect.isFailure(
            reopened.prepare(threadId, pending, { ...snapshot, note: "replacement" }),
          ),
        ).toBe(true);
        const again = yield* reopened.prepare(threadId, yield* reopened.latest(threadId), null);
        expect(again.retry).toBe(true);
        expect(again.snapshot).toEqual(snapshot);
        expect(again.record.requestKey).toBe(pending.requestKey);
        expect(again.record.operationId).toBe(record.operationId);
        expect(yield* Effect.isFailure(reopened.abandon(threadId, 0))).toBe(true);
        const done = yield* reopened.abandon(threadId, again.record.operationRevision!);
        expect(done.pendingOperation).toBeNull();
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
const delivered = Effect.fnUntraced(function* () {
  const fs = yield* FileSystem.FileSystem;
  const dir = yield* fs.makeTempDirectoryScoped();
  const store = yield* makeStore(dir);
  const { record } = yield* store.prepare(threadId, null, {
    ...snapshot,
    git: {
      ...snapshot.git,
      isGit: true,
      branch: "test",
      headShort: "aaaaaaaa",
      headSha: "a".repeat(40),
    },
  });
  const row = yield* store.save({
    ...record,
    phase: "SUBMITTED",
    itemUid: "u",
    itemNumber: 7,
    itemVersion: 4,
    lastEventId: 9,
    confirmed: {
      itemUid: "u",
      sourceId: "t3:thread:1",
      botId: "bot",
      laneId: null,
      operationDigest: record.operationDigest,
      requestKey: record.requestKey,
      lastEventId: 9,
    },
  });
  return { row, store, dir };
});
const observed = {
  ok: true,
  itemUid: "u",
  botId: "bot",
  itemNumber: 7,
  itemVersion: 5,
  lastEventId: 13,
  itemStatus: "working",
  ackVerified: true,
  ackEventId: 12,
  needsYou: false,
  botSummary: "progress",
  latestEvents: [{ id: 12, byBot: true, kind: "commented", text: "progress" }],
  git: { head: "b".repeat(40), commitCount: 1, dirtyCount: 2, commits: ["test"] },
};
it.layer(Layer.merge(NodeServices.layer, NodeCrypto.layer))("Orca observation and return", (it) => {
  it.effect(
    "skips Python for ordinary and cached threads, rejects stale acknowledgements and preserves offline cache",
    () =>
      Effect.gen(function* () {
        const { store, dir } = yield* delivered();
        const commands: string[] = [];
        let result: Record<string, unknown> = { ...observed, ackEventId: 9 };
        const api = makeObservation(store, (command) => {
          commands.push(command);
          return Effect.succeed(result);
        });
        const refresh = { threadId, refresh: true };
        expect(
          yield* api.status({ threadId: ThreadId.make("other"), refresh: true }, true),
        ).toEqual({ handedOff: false });
        expect(yield* api.status({ threadId }, true)).toMatchObject({ phase: "SUBMITTED" });
        expect(commands).toEqual([]);
        expect(yield* api.status(refresh, true)).toMatchObject({
          phase: "SUBMITTED",
          ackVerified: false,
        });
        result = { ...observed, itemStatus: "planned" };
        expect(yield* api.status(refresh, true)).toMatchObject({
          phase: "ORCA_ACKNOWLEDGED",
          ackVerified: true,
        });
        result = observed;
        const active = yield* api.status(refresh, true);
        expect(active).toMatchObject({ phase: "ORCA_ACTIVE", git: { commitCount: 1 } });
        result = { offline: true };
        expect(yield* api.status(refresh, true)).toMatchObject({
          ...active,
          revision: 2,
          offline: true,
        });
        expect(yield* api.status({ threadId }, true, false)).toMatchObject({
          botSummary: null,
          latestEvents: [{ text: "" }],
          git: { commits: [] },
        });
        expect(commands).toEqual(Array(4).fill("inspect-item"));
        const reopened = yield* makeStore(dir);
        expect(yield* reopened.latest(threadId)).toMatchObject({
          ackEventId: 12,
          lastEventId: 13,
          itemVersion: 5,
          timingsMs: { "inspect-item": 0 },
        });
        expect(yield* api.status({ threadId }, false)).toMatchObject({ git: null });
        for (const mismatch of [
          { itemUid: "x" },
          { botId: "x" },
          { itemNumber: 8 },
          { itemVersion: 2 },
          { lastEventId: 1 },
        ]) {
          result = { ...observed, ...mismatch };
          expect(yield* Effect.isFailure(api.status(refresh, true))).toBe(true);
        }
      }),
  );
  it.effect(
    "journals before sending, reuses a lost request and resumes checkout without a second comment or thread",
    () =>
      Effect.gen(function* () {
        const { store, row, dir } = yield* delivered();
        const keys: string[] = [];
        const target = ThreadId.make("isolated");
        let attempts = 0;
        const service = (instance: typeof store) =>
          makeReturn(
            instance,
            makeObservation(instance, (command, input) =>
              Effect.gen(function* () {
                const saved = yield* instance.latest(threadId);
                if (command === "inspect-item") {
                  expect(saved?.returnRequestKey).toBeUndefined();
                  return observed;
                }
                expect(input).toMatchObject({
                  requestKey: saved?.returnRequestKey,
                  worktree: "/test",
                  baseHead: "a".repeat(40),
                });
                expect(command).toBe("request-return");
                keys.push(saved?.returnRequestKey ?? "");
                return keys.length === 1
                  ? { offline: true }
                  : { ...observed, returnRequest: "sent" };
              }),
            ),
            (original, workspace) => {
              expect(workspace).toBe("/test");
              expect(original.sourceRef.projectId).toBe("project");
              return Effect.succeed((brief) => {
                attempts++;
                expect(brief).toMatchObject({
                  baseline: observed.git.head,
                  orcaMayStillBeRunning: true,
                  originalWorktreePreserved: true,
                  botSummary: "progress",
                });
                return attempts === 1 ? Effect.fail("checkout failure") : Effect.succeed(target);
              });
            },
          );
        const first = service(store);
        expect(yield* Effect.isFailure(first({ threadId, revision: 0 }))).toBe(true);
        expect(keys).toEqual([]);
        expect(yield* Effect.isFailure(first({ threadId, revision: row.revision }))).toBe(true);
        const reopened = yield* makeStore(dir);
        const retry = service(reopened);
        const latest = () =>
          reopened
            .latest(threadId)
            .pipe(Effect.map((r) => ({ threadId, revision: r?.operationRevision ?? 0 })));
        expect(yield* Effect.isFailure(retry(yield* latest()))).toBe(true);
        expect(yield* reopened.latest(threadId)).toMatchObject({
          phase: "RETURN_READY",
          exclusiveWriteAvailable: false,
        });
        expect(yield* retry(yield* latest())).toMatchObject({
          resumed: false,
          threadId: target,
          exclusiveWriteAvailable: false,
        });
        expect(yield* retry(yield* latest())).toMatchObject({
          resumed: true,
          threadId: target,
        });
        expect(yield* reopened.latest(threadId)).toMatchObject({
          phase: "T3_ACTIVE",
          returnThreadId: target,
        });
        expect(keys).toEqual(Array(2).fill("t3-return:" + row.operationId));
        expect(attempts).toBe(2);
      }),
  );
  it.effect("upgrades a verified legacy snapshot and never substitutes a failed candidate", () =>
    Effect.gen(function* () {
      const { store, dir, row } = yield* delivered();
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const file = path.join(dir, "orca-handoff", "records", row.handoffId + ".json");
      const {
        operationRevision: _rev,
        lastConfirmed: _base,
        pendingOperation: _pending,
        ...legacy
      } = row;
      yield* fs.writeFileString(file, JSON.stringify(legacy));
      const restored = yield* store.latest(threadId);
      expect(restored?.lastConfirmed).toEqual(row.lastConfirmed);
      expect(restored?.operationRevision).toBe(row.revision);
      yield* fs.writeFileString(
        file,
        JSON.stringify({
          ...legacy,
          phase: "BLOCKED",
          requestKey: "different",
          operationDigest: "other",
        }),
      );
      const invalid = yield* store.latest(threadId);
      expect(invalid?.lastConfirmed).toBeNull();
      expect(invalid?.lastAttemptError).toBe("confirmed_baseline_unavailable");
      const api = makeObservation(store, () => Effect.die("must not call Bridge"));
      expect(yield* Effect.isFailure(api.source(invalid!))).toBe(true);
    }),
  );
  it.effect("discards only the matching pending return and keeps the confirmed handoff", () =>
    Effect.gen(function* () {
      const { store, row } = yield* delivered();
      const pending = yield* store.save({ ...row, returnRequestKey: "saved" });
      expect(yield* Effect.isFailure(store.abandon(threadId, row.operationRevision!))).toBe(true);
      const result = yield* store.abandon(threadId, pending.operationRevision!);
      expect(result.returnRequestKey).toBeUndefined();
      expect(result.lastConfirmed).toEqual(row.lastConfirmed);
      expect(result.lastAttemptError).toBe("abandoned");
      expect((yield* store.prepare(threadId, result, { ...snapshot, note: "retry" })).retry).toBe(
        false,
      );
    }),
  );
  it.effect("does not reserve a return key when verification fails or no write was attempted", () =>
    Effect.gen(function* () {
      for (const preflightFailure of [true, false]) {
        const { row, store } = yield* delivered();
        const commands: string[] = [];
        const api = makeObservation(store, (command) => {
          commands.push(command);
          return Effect.succeed(
            command === "inspect-item"
              ? { ...observed, git: preflightFailure ? null : observed.git }
              : { ok: false, writeAttempted: false, offline: true },
          );
        });
        const run = makeReturn(store, api, () =>
          Effect.succeed(() => Effect.fail("unexpected checkout")),
        );
        expect(yield* Effect.isFailure(run({ threadId, revision: row.operationRevision! }))).toBe(
          true,
        );
        expect(commands).toEqual(
          preflightFailure ? ["inspect-item"] : ["inspect-item", "request-return"],
        );
        expect((yield* store.latest(threadId))?.returnRequestKey).toBeUndefined();
      }
    }),
  );
  it.effect("freezes the confirmed baseline across blocked appends and restarts", () =>
    Effect.gen(function* () {
      const { store, row, dir } = yield* delivered();
      const { record } = yield* store.prepare(threadId, row, {
        ...snapshot,
        note: "other",
        workspacePath: "/different",
        git: { ...snapshot.git, worktreePath: "/different" },
      });
      const raw = { ...record, ok: false, phase: "BLOCKED", failureCode: "conflict_closed" };
      yield* store.save(receiptUpdate(record, raw, {}));
      const reopened = yield* makeStore(dir);
      const failed = (yield* reopened.latest(threadId))!;
      expect(failed.lastConfirmed).toEqual(row.lastConfirmed);
      expect(failed.lastAttemptError).toBe("conflict_closed");
      expect(failed.pendingOperation?.stage).toBe("failed");
      const api = makeObservation(reopened, (command, input) => {
        expect(input).toMatchObject({
          operationId: row.operationId,
          worktree: "/test",
          baseHead: "a".repeat(40),
          snapshotDigest: row.snapshotDigest,
        });
        return Effect.succeed(
          command === "request-return" ? { ...observed, returnRequest: "sent" } : observed,
        );
      });
      const run = makeReturn(reopened, api, (_, path) => {
        expect(path).toBe("/test");
        return Effect.succeed(() => Effect.succeed(ThreadId.make("isolated")));
      });
      yield* run({ threadId, revision: failed.operationRevision! });
      expect((yield* reopened.latest(threadId))?.returnRequestKey).toBe(
        "t3-return:" + row.operationId,
      );
    }),
  );
  it.effect(
    "restarts an interrupted append before and after dispatch with one immutable payload",
    () =>
      Effect.gen(function* () {
        const { store, row, dir } = yield* delivered();
        const other = yield* makeStore(dir);
        expect(
          yield* store.exclusive(
            threadId,
            Effect.isFailure(other.exclusive(threadId, Effect.void)),
          ),
        ).toBe(true);
        const candidate = { ...snapshot, note: "new" };
        const first = yield* store.prepare(threadId, row, candidate);
        const resumed = yield* other.prepare(threadId, yield* other.latest(threadId), null);
        expect(resumed.record.pendingOperation?.stage).toBe("prepared");
        const plan = {
          writeMethod: "post_comment",
          expectedVersion: 4,
          payload: {
            requestKey: first.record.requestKey,
            botId: "bot",
            expectedVersion: 4,
            itemNumber: 7,
            body: "spec",
          },
        };
        let attempts = 0;
        const deliver = makeDelivery(other, (input) =>
          Effect.gen(function* () {
            attempts++;
            if (attempts === 1) {
              expect(input).toMatchObject({ operation: { prepareOnly: true, retry: false } });
              return { action: "prepared", preparedWrite: plan };
            }
            expect(input).toMatchObject({
              operation: {
                requestKey: first.record.requestKey,
                preparedWrite: plan,
                retry: attempts === 3,
              },
            });
            expect((yield* store.latest(threadId))?.pendingOperation).toMatchObject({
              stage: "sent_unknown",
              preparedWrite: plan,
            });
            if (attempts === 2) return yield* Effect.fail("lost receipt");
            return {
              ...first.record,
              ok: true,
              phase: "SUBMITTED",
              sourceId: "t3:thread:1",
              itemUid: "u",
              itemNumber: 7,
              itemVersion: 5,
              lastEventId: 10,
            };
          }),
        );
        const lost = yield* deliver(resumed.record, resumed.snapshot);
        const pending = yield* other.save(receiptUpdate(lost.record, lost.raw, {}));
        expect(pending.phase).toBe("RECONCILING");
        const replay = yield* store.prepare(threadId, pending, null);
        const done = yield* deliver(replay.record, replay.snapshot);
        const submitted = yield* store.save(receiptUpdate(done.record, done.raw, {}));
        expect(submitted.pendingOperation).toBeNull();
        expect(submitted.lastConfirmed?.operationId).toBe(first.record.operationId);
        expect(alreadyConfirmed(submitted, candidate)).toBe(true);
        expect(alreadyConfirmed(submitted, snapshot)).toBe(false);
        expect(attempts).toBe(3);
      }),
  );
  it.effect("never provisions from unrelated or unavailable baselines", () =>
    Effect.gen(function* () {
      const { row, store } = yield* delivered();
      const api = makeObservation(store, () =>
        Effect.succeed({
          ...observed,
          returnRequest: "read_only",
          git: { ...observed.git, commitCount: null },
        }),
      );
      expect(yield* Effect.isFailure(api.observe(row, "request-return", true))).toBe(true);
      expect((yield* store.latest(threadId))?.returnBrief).toBeUndefined();
    }),
  );
});
it.live(
  "creates a sibling checkout from the recorded commit and binds a fresh, idle thread in the same project",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const cwd = path.join(root, "original");
      const checkout = path.join(root, "return");
      yield* fs.makeDirectory(cwd);
      const vcs = yield* VcsProcess.VcsProcess;
      const git = (...args: string[]) => vcs.run({ command: "git", operation: "test", cwd, args });
      yield* git("init", "-q");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "--allow-empty",
        "-qm",
        "baseline",
      );
      const baseline = (yield* git("rev-parse", "HEAD")).stdout.trim();
      yield* fs.writeFileString(path.join(cwd, "private.txt"), "unsaved");
      const { row } = yield* delivered();
      let createCount = 0;
      const commands: Record<string, unknown>[] = [];
      const bindings: { threadId: string; worktreePath: string }[] = [];
      let departed = false;
      const service = yield* makeIsolation.pipe(
        Effect.provideService(ProjectService, {
          getById: () => Effect.succeedSome({ workspaceRoot: cwd }),
        } as never),
        Effect.provideService(ProjectionStoreV2, {
          getThreadWorktreePaths: () => Effect.succeed(bindings),
          getThreadShell: (id: string) =>
            Effect.succeed(
              id === threadId
                ? {
                    projectId: "project",
                    title: "source",
                    worktreePath: cwd,
                    archivedAt: null,
                    lineage: { relationshipToParent: null },
                    creationSource: "web",
                    handoff: departed ? { state: "departed" } : null,
                  }
                : { projectId: "project", worktreePath: checkout },
            ),
        } as never),
        Effect.provideService(OrchestratorV2, {
          dispatch: (command: Record<string, unknown>) => Effect.sync(() => commands.push(command)),
        } as never),
        Effect.provideService(GitWorkflowService, {
          createWorktree: (input: VcsCreateWorktreeInput) =>
            Effect.gen(function* () {
              expect(input).toMatchObject({
                cwd,
                refName: baseline,
                startFromOrigin: false,
                path: null,
              });
              createCount++;
              yield* git("worktree", "add", "-b", input.newRefName!, checkout, input.refName);
              return { worktree: { path: checkout } };
            }),
        } as never),
      );
      const create = yield* service(row, cwd);
      const brief = {
        itemNumber: 7,
        itemStatus: "working",
        baseline,
        botSummary: null,
        latestComment: null,
        needsYou: false,
        dirtyCount: 1,
        originalWorktreePreserved: true,
        orcaMayStillBeRunning: true,
        returnRequest: "sent",
      } as const;
      const id = yield* create(brief);
      expect(id).not.toBe(threadId);
      expect(commands[0]).toMatchObject({
        type: "thread.create",
        projectId: "project",
        threadId: id,
        worktreePath: checkout,
      });
      expect(commands[0]).not.toHaveProperty("initialMessage");
      expect(yield* fs.readFileString(path.join(cwd, "private.txt"))).toBe("unsaved");
      expect(yield* fs.exists(path.join(checkout, "private.txt"))).toBe(false);
      expect(yield* create(brief)).toBe(id);
      expect(commands[0]).toEqual(commands[1]);
      expect(createCount).toBe(1);
      expect(yield* Effect.isFailure(create({ ...brief, baseline: "f".repeat(40) }))).toBe(true);
      expect(
        yield* Effect.isFailure(
          service(row, checkout).pipe(Effect.flatMap((reuse) => reuse(brief))),
        ),
      ).toBe(true);
      const untracked = path.join(checkout, "untracked");
      yield* fs.writeFileString(untracked, "do not overwrite");
      expect(yield* Effect.isFailure(create(brief))).toBe(true);
      yield* fs.remove(untracked);
      bindings.push({ threadId: "another", worktreePath: checkout });
      expect(yield* Effect.isFailure(create(brief))).toBe(true);
      departed = true;
      expect(yield* Effect.isFailure(service(row, cwd))).toBe(true);
      expect(commands).toHaveLength(2);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.merge(
          NodeCrypto.layer,
          VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer)),
        ),
      ),
    ),
);
