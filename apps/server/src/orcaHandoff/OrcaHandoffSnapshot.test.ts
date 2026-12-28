import * as Layer from "effect/Layer";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { expect, it } from "@effect/vitest";
import { MessageId, RunId, ThreadId, PlanId, NodeId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2ConversationMessage,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import { inspectGit, contextFacts, resolveWorkspace, writerFacts } from "./OrcaHandoffSnapshot.ts";

const now = DateTime.makeUnsafe("2026-12-20T00:00:00.000Z");
const threadId = ThreadId.make("thread");
const instanceId = ProviderInstanceId.make("example");
function run(n: number, status: OrchestrationV2Run["status"] = "completed"): OrchestrationV2Run {
  return {
    id: RunId.make("r" + n),
    threadId,
    status,
    ordinal: n,
    providerInstanceId: instanceId,
    modelSelection: { instanceId, model: "test" },
    providerThreadId: null,
    rootNodeId: null,
    userMessageId: MessageId.make("m" + n),
    freshContext: n !== 1,
    activeAttemptId: null,
    requestedAt: now,
    startedAt: now,
    completedAt: now,
    checkpointId: null,
    contextHandoffId: null,
  };
}
function message(n: number, text: string): OrchestrationV2ConversationMessage {
  return {
    id: MessageId.make("m" + n),
    threadId,
    role: "user",
    createdBy: "user",
    creationSource: "web",
    text,
    runId: RunId.make("r" + n),
    nodeId: null,
    attachments: [],
    streaming: false,
    createdAt: now,
    updatedAt: now,
  };
}

it("uses the last started fresh context for origin, constraints, plans and tail", () => {
  const plans = [1, 2].map((n) => ({
    kind: "proposed_plan" as const,
    markdown: "plan" + n,
    id: PlanId.make("p" + n),
    threadId,
    runId: RunId.make("r" + n),
    nodeId: NodeId.make("n"),
    status: "active" as const,
  }));
  const facts = contextFacts({
    runs: [run(1), run(2), run(3, "rolled_back"), run(4, "queued")],
    turnItems: [],
    messages: [
      message(1, "discard"),
      message(2, "current"),
      message(3, "rolled back"),
      message(4, "constraint"),
    ],
    plans,
  });
  expect(facts.originPrompt).toBe("current");
  expect(facts.constraints).toEqual(["constraint"]);
  expect(facts.plans).toEqual([plans[1]]);
  expect(facts.messages.map((m) => m.text)).toEqual(["current", "constraint"]);
});
it("uses only the owning workspace and fails closed on waiting or inconsistent writer facts", () => {
  expect(resolveWorkspace(null, "/project")).toBe("/project");
  expect(resolveWorkspace(null, undefined)).toBeUndefined();
  expect(resolveWorkspace("/worktree", "/project")).toBe("/worktree");
  const shell = {
    status: "idle" as const,
    activeRunId: null,
    pendingRuntimeRequest: null,
    pendingBackgroundTasks: [],
  };
  const records = { runs: [], runtimeRequests: [] };
  expect(writerFacts(records, shell).writerState.safeImmediateWrite).toBe(true);
  expect(writerFacts(records, { ...shell, status: "waiting" }).writerState.safeImmediateWrite).toBe(
    false,
  );
  expect(
    writerFacts({ ...records, runs: [run(1, "queued")] }, shell).writerState.safeImmediateWrite,
  ).toBe(false);
  expect(
    writerFacts(records, { ...shell, runningSubagentCount: 1 }).writerState.safeImmediateWrite,
  ).toBe(false);
});

it.live(
  "inspects index-only gitlinks and fingerprints content changes with the same dirty count",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const cwd = yield* fs.makeTempDirectoryScoped();
      const vcs = yield* VcsProcess.VcsProcess;
      const git = (...args: string[]) => vcs.run({ operation: "test", command: "git", cwd, args });
      yield* git("init", "-q");
      const file = path.join(cwd, "data");
      yield* fs.writeFileString(file, "initial");
      yield* git("add", "data");
      yield* git(
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.org",
        "commit",
        "-m",
        "initial",
      );
      const sha = (yield* git("rev-parse", "HEAD")).stdout.trim();
      yield* git("update-index", "--add", "--cacheinfo", "160000," + sha + ",module");
      yield* fs.writeFileString(file, "x".repeat(8000));
      const a = yield* inspectGit(cwd, true);
      yield* fs.writeFileString(file, "x".repeat(8000) + "y");
      const b = yield* inspectGit(cwd, true);
      expect(a.repositories[0]).toMatchObject({
        relativePath: "module",
        metadataMismatch: true,
        initialized: false,
        indexGitlink: sha,
      });
      expect(a.dirtyCount).toBe(b.dirtyCount);
      expect(a.patchDigest).not.toBe(b.patchDigest);
    }).pipe(
      Effect.scoped,
      Effect.provide(VcsProcess.layer.pipe(Layer.provideMerge(NodeServices.layer))),
    ),
);
