import { CommandId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrcaHandoffReturnResponse } from "@t3tools/contracts/environmentHttp";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import { GitWorkflowService } from "../git/GitWorkflowService.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";
import { eligibleForHandoff, handoffError } from "./OrcaHandoffSnapshot.ts";
import type { Store, makeObservation } from "./OrcaHandoffObservation.ts";
import type { HandoffRecordV1 } from "./OrcaHandoffStore.ts";

export function returnCheckout(list: string, branch: string, baseline: string) {
  for (const block of list.split("\0\0")) {
    const fields = block.split("\0");
    if (fields.includes("branch refs/heads/" + branch)) {
      if (!fields.includes("HEAD " + baseline) || !fields[0]?.startsWith("worktree "))
        return { conflict: true } as const;
      return { conflict: false, path: fields[0].slice(9) } as const;
    }
  }
  return null;
}

export const makeIsolation = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const git = yield* GitWorkflowService;
  const vcs = yield* VcsProcess;
  const projects = yield* ProjectService;
  const projections = yield* ProjectionStoreV2;
  const orchestrator = yield* OrchestratorV2;
  const read = Effect.fn("OrcaHandoff.git")(function* (cwd: string, ...args: string[]) {
    const result = yield* vcs.run({
      command: "git",
      operation: "OrcaHandoff.return",
      cwd,
      args: ["--no-optional-locks", ...args],
    });
    return result.stdout;
  });
  return Effect.fn("OrcaHandoff.isolation")(function* (row: HandoffRecordV1, original: string) {
    const shell = yield* projections.getThreadShell(ThreadId.make(row.sourceRef.threadId));
    if (!shell || shell.projectId !== row.sourceRef.projectId || !eligibleForHandoff(shell))
      return yield* handoffError("Source thread is unavailable or moved.");
    const project = Option.getOrUndefined(yield* projects.getById(shell.projectId));
    if (!project) return yield* handoffError("Source project is unavailable.");
    const cwd = project.workspaceRoot;
    const common = Effect.fnUntraced(function* (dir: string) {
      return yield* fs.realPath(
        (yield* read(dir, "rev-parse", "--path-format=absolute", "--git-common-dir")).trim(),
      );
    });
    const repo = yield* common(cwd);
    if (repo !== (yield* common(original)))
      return yield* handoffError("Orca checkout belongs to a different repository.");
    const source = yield* fs.realPath(original);
    const root = yield* fs.realPath(cwd);
    // A retry after checkout or dispatch must reuse the same branch and command identity.
    const op = row.lastConfirmed?.operationId;
    if (!op) return yield* handoffError("Missing confirmed operation.");
    const branch = "t3/orca-return-" + op;
    const threadId = ThreadId.make("thread:orca-return:" + op);
    return Effect.fn("OrcaHandoff.createIsolatedThread")(function* (
      brief: OrcaHandoffReturnResponse["brief"],
    ) {
      const prior = returnCheckout(
        yield* read(cwd, "worktree", "list", "--porcelain", "-z"),
        branch,
        brief.baseline,
      );
      if (prior?.conflict)
        return yield* handoffError("Return branch no longer matches the confirmed baseline.");
      const checkout =
        prior?.path ??
        (yield* git.createWorktree({
          cwd,
          refName: brief.baseline,
          newRefName: branch,
          path: null,
          startFromOrigin: false,
        })).worktree.path;
      const target = yield* fs.realPath(checkout);
      // Project roots may be subdirectories. Compare Git's physical checkout identities too.
      const gitDir = Effect.fnUntraced(function* (dir: string) {
        return yield* fs.realPath((yield* read(dir, "rev-parse", "--absolute-git-dir")).trim());
      });
      const targetGit = yield* gitDir(target);
      if (
        !path.relative(source, target) ||
        !path.relative(root, target) ||
        targetGit === (yield* gitDir(source)) ||
        targetGit === (yield* gitDir(root)) ||
        (yield* common(target)) !== repo ||
        (yield* read(target, "rev-parse", "HEAD")).trim() !== brief.baseline ||
        (yield* read(target, "symbolic-ref", "HEAD")).trim() !== "refs/heads/" + branch
      )
        return yield* handoffError("Unable to verify isolated return checkout.");
      if (prior) {
        const state = yield* read(
          target,
          "status",
          "--porcelain=v1",
          "-z",
          "--untracked-files=all",
          "--ignore-submodules=none",
        );
        if (state)
          return yield* handoffError(
            "Return checkout has local changes. Review and clean it before retrying.",
          );
        for (const binding of yield* projections.getThreadWorktreePaths()) {
          if (binding.threadId === threadId) continue;
          const bound = yield* fs
            .realPath(binding.worktreePath)
            .pipe(Effect.orElseSucceed(() => binding.worktreePath));
          const relative = path.relative(target, bound);
          if (
            !relative ||
            (!path.isAbsolute(relative) &&
              relative !== ".." &&
              !relative.startsWith(".." + path.sep))
          )
            return yield* handoffError(
              "Return checkout is bound to another thread. Release it before retrying.",
            );
        }
      }
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("orca-return:" + op),
        threadId,
        projectId: shell.projectId,
        title: "OrcaBot #" + brief.itemNumber + " · " + shell.title.slice(0, 100),
        createdBy: "user",
        creationSource: "web",
        modelSelection: shell.modelSelection,
        runtimeMode: shell.runtimeMode,
        interactionMode: shell.interactionMode,
        branch,
        worktreePath: target,
      });
      const created = yield* projections.getThreadShell(threadId);
      if (created?.projectId !== shell.projectId || created.worktreePath !== target)
        return yield* handoffError("Return thread binding could not be verified.");
      return threadId;
    });
  });
});

export function makeReturn<E, F, G>(
  store: Store,
  observation: ReturnType<typeof makeObservation<E>>,
  isolation: (
    row: HandoffRecordV1,
    original: string,
  ) => Effect.Effect<(brief: OrcaHandoffReturnResponse["brief"]) => Effect.Effect<ThreadId, G>, F>,
) {
  return Effect.fn("OrcaHandoff.return")(function* (input: {
    threadId: ThreadId;
    revision: number;
  }) {
    const start = yield* Clock.currentTimeMillis;
    let row = yield* store.latest(input.threadId);
    if (!row?.lastConfirmed || row.phase === "RECONCILING" || row.phase === "PREPARING")
      return yield* handoffError("Reconcile the original handoff before returning.");
    if (input.revision !== row.operationRevision)
      return yield* handoffError("Refresh the handoff before returning.");
    const base = row.lastConfirmed;
    const create = yield* isolation(row, base.worktreePath);
    if (row.returnThreadId && row.returnBrief)
      return {
        threadId: row.returnThreadId,
        brief: row.returnBrief,
        resumed: true,
        exclusiveWriteAvailable: false,
      } satisfies OrcaHandoffReturnResponse;
    if (!base.headSha)
      return yield* handoffError("A Git checkout is required for isolated return.");
    if (!row.returnBrief) {
      const first = !row.returnRequestKey;
      if (first) {
        const checked = yield* observation.observe(row, "inspect-item", true, true);
        row = yield* store.save({ ...checked, returnRequestKey: "t3-return:" + base.operationId });
      }
      row = yield* observation.observe(row, "request-return", true, false, first);
    }
    const brief = row.returnBrief;
    if (!brief)
      return yield* handoffError("Return not confirmed. Refresh and retry with the saved key.");
    const threadId = yield* create(brief);
    yield* store.save({
      ...row,
      returnThreadId: threadId,
      phase: "T3_ACTIVE",
      exclusiveWriteAvailable: false,
      timingsMs: { ...row.timingsMs, returnTotal: (yield* Clock.currentTimeMillis) - start },
    });
    return {
      threadId,
      brief,
      resumed: false,
      exclusiveWriteAvailable: false,
    } satisfies OrcaHandoffReturnResponse;
  }, Effect.uninterruptible);
}
