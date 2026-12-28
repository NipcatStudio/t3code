// oxlint-disable-next-line effecttsgo/node-builtin-import -- Git streams binary patches incrementally, without buffering them in memory.
import * as NodeCrypto from "node:crypto";
import * as Schema from "effect/Schema";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  isProviderNativeSubagentThread,
  linkOriginIsFenced,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import {
  contextBoundaryOrdinal,
  isScheduledFreshRun,
} from "../orchestration-v2/contextBoundary.ts";
import { cancelledBeforeStart } from "../orchestration-v2/RestartBackgroundNote.ts";
import { ProjectionStoreV2, type ProjectionRecords } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import { ServerConfig } from "../config.ts";
import { VcsProcess } from "../vcs/VcsProcess.ts";

class HandoffError extends Schema.TaggedError<HandoffError>()("HandoffError", {
  message: Schema.String,
}) {}
export const handoffError = (message: string) => new HandoffError({ message });
export const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export function digest(value: unknown) {
  return NodeCrypto.createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

type Records = ProjectionRecords<"runs" | "messages" | "turnItems" | "plans" | "runtimeRequests">;
export function contextFacts(records: Pick<Records, "runs" | "messages" | "turnItems" | "plans">) {
  const boundary = contextBoundaryOrdinal(records);
  const kept = new Set(
    records.runs
      .filter(
        (run) =>
          run.ordinal >= boundary &&
          run.status !== "rolled_back" &&
          !cancelledBeforeStart(run) &&
          !isScheduledFreshRun(run, records.turnItems),
      )
      .map((run) => run.id),
  );
  const dialogue = records.messages.filter(
    (m) =>
      (m.runId === null ? boundary === 0 : kept.has(m.runId)) &&
      m.role !== "system" &&
      !m.notification &&
      !m.workflowScript &&
      !m.idleCompaction &&
      !m.scheduledTaskId &&
      !m.delegatedCompletion,
  );
  const prompts = dialogue.filter(
    (m) => m.role === "user" && m.createdBy === "user" && !m.senderThreadId && !m.linkedSender,
  );
  return {
    boundary,
    originPrompt: prompts[0]?.text ?? null,
    constraints: prompts
      .slice(1)
      .slice(-5)
      .map((m) => m.text),
    messages: dialogue.slice(-12).map(({ id, role, text, runId }) => ({ id, role, text, runId })),
    plans: records.plans.filter(
      (p) => p.status !== "superseded" && (p.runId === null ? boundary === 0 : kept.has(p.runId)),
    ),
  };
}

export function writerFacts(
  records: Pick<Records, "runs" | "runtimeRequests">,
  shell: Pick<
    OrchestrationV2ThreadShell,
    | "status"
    | "activeRunId"
    | "pendingBackgroundTasks"
    | "runningSubagentCount"
    | "pendingRuntimeRequest"
    | "handoffBlocked"
    | "activityRunStatus"
  >,
) {
  const activeRuns = records.runs
    .filter((r) => ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some((s) => r.status === s))
    .map(({ id, status }) => ({ id, status }));
  const pendingRequests = records.runtimeRequests
    .filter((r) => r.status === "pending")
    .map(({ id, kind }) => ({ id, kind }));
  const pendingBackgroundTasks = shell.pendingBackgroundTasks;
  const reasons: string[] = [];
  if (
    !["idle", "completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
      shell.status,
    ) ||
    shell.activeRunId !== null ||
    shell.handoffBlocked ||
    shell.activityRunStatus ||
    activeRuns.length
  )
    reasons.push("active_run");
  if (shell.pendingRuntimeRequest !== null || pendingRequests.length)
    reasons.push("pending_request");
  if (pendingBackgroundTasks?.length !== 0 || shell.runningSubagentCount)
    reasons.push("background_work");
  return {
    activeRuns,
    pendingRequests,
    pendingBackgroundTasks,
    writerState: {
      status: shell.status,
      state: reasons[0] ?? "idle",
      reasons,
      safeImmediateWrite: reasons.length === 0,
      activeRunId: shell.activeRunId,
    },
  };
}

function gitlinks(output: string) {
  const links = new Map<string, string>();
  for (const row of output.split("\0")) {
    const match = /^160000 (?:commit )?([a-f0-9]+)(?: [0-3])?\t([\s\S]+)$/.exec(row);
    if (match?.[1] && match[2]) links.set(match[2], match[1]);
  }
  return links;
}

export const inspectGit = Effect.fn("OrcaHandoff.inspectGit")(function* (
  workspacePath: string,
  fingerprint: boolean,
) {
  const vcs = yield* VcsProcess;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  if (!path.isAbsolute(workspacePath)) return yield* handoffError("No absolute workspace path.");
  const run = (cwd: string, args: string[], optional = false) =>
    vcs.run({
      operation: "OrcaHandoff.inspect",
      command: "git",
      cwd,
      args: ["--no-optional-locks", ...args],
      allowNonZeroExit: optional,
      maxOutputBytes: 64 * 1024 * 1024,
      timeoutMs: 15000,
    });
  const root = yield* run(workspacePath, ["rev-parse", "--show-toplevel"], true);
  if (root.exitCode !== 0) {
    if (!root.stderr.includes("not a git repository"))
      return yield* handoffError("Git workspace inspection failed.");
    return {
      isGit: false,
      worktreePath: workspacePath,
      worktreeKind: "non-git",
      headSha: null,
      headShort: null,
      branch: null,
      dirty: false,
      stagedCount: 0,
      unstagedCount: 0,
      dirtyCount: 0,
      untrackedCount: 0,
      dirtyFiles: [],
      repositories: [],
      patchDigest: null,
    };
  }
  const worktreePath = path.normalize(root.stdout.trimEnd());
  const git = (...args: string[]) => run(worktreePath, args).pipe(Effect.map((r) => r.stdout));
  const statusArgs = [
    "status",
    "--porcelain=v1",
    "--ignore-submodules=none",
    "--untracked-files=all",
  ];
  const [head, branch, status, tree, staged, common] = yield* Effect.all(
    [
      git("rev-parse", "--verify", "HEAD"),
      git("rev-parse", "--abbrev-ref", "HEAD"),
      git(...statusArgs),
      git("ls-tree", "-rz", "HEAD"),
      git("ls-files", "--stage", "-z"),
      git("rev-parse", "--git-common-dir"),
    ],
    { concurrency: 4 },
  );
  const dirtyFiles = status.split(/\r?\n/).filter(Boolean);
  const headLinks = gitlinks(tree),
    indexLinks = gitlinks(staged);
  const metadata = new Set<string>();
  if (yield* fs.exists(path.join(worktreePath, ".gitmodules"))) {
    const config = yield* run(
      worktreePath,
      ["config", "-z", "-f", ".gitmodules", "--get-regexp", "^submodule\\..*\\.path$"],
      true,
    );
    if (config.exitCode > 1) return yield* handoffError("Invalid .gitmodules");
    for (const row of config.stdout.split("\0"))
      if (row) metadata.add(row.slice(row.indexOf("\n") + 1));
  }
  const names = Array.from(
    new Set([...metadata, ...headLinks.keys(), ...indexLinks.keys()]),
  ).sort();
  const repositories = yield* Effect.forEach(
    names,
    Effect.fnUntraced(function* (relativePath) {
      const dir = path.resolve(worktreePath, relativePath);
      const valid =
        dir.startsWith(worktreePath + path.sep) &&
        !path.isAbsolute(relativePath) &&
        !relativePath.split(/[\\/]/).includes("..");
      const initialized =
        valid &&
        (yield* fs.exists(path.join(dir, ".git"))) &&
        path.normalize(yield* fs.realPath(dir)) === dir;
      const checkoutHead = initialized
        ? (yield* run(dir, ["rev-parse", "--verify", "HEAD"])).stdout.trim()
        : null;
      const rows = initialized
        ? (yield* run(dir, statusArgs)).stdout.split(/\r?\n/).filter(Boolean)
        : [];
      const indexGitlink = indexLinks.get(relativePath) ?? null;
      return {
        relativePath,
        headCommit: headLinks.get(relativePath) ?? null,
        indexGitlink,
        checkoutHead,
        dirty: rows.length > 0 || (initialized && checkoutHead !== indexGitlink),
        untrackedCount: rows.filter((x) => x.startsWith("?? ")).length,
        metadataMismatch:
          !valid || !metadata.has(relativePath) || !headLinks.has(relativePath) || !indexGitlink,
        initialized,
      };
    }),
    { concurrency: 4 },
  );
  let patchDigest: string | null = null;
  if (fingerprint && dirtyFiles.length) {
    const hash = NodeCrypto.createHash("sha256");
    yield* vcs.run({
      operation: "OrcaHandoff.diff",
      command: "git",
      cwd: worktreePath,
      args: ["diff", "--binary", "HEAD", "--no-ext-diff", "--no-textconv", "--"],
      maxOutputBytes: 4096,
      outputMode: "truncate",
      onStdoutChunk: (chunk) => {
        hash.update(chunk);
      },
    });
    patchDigest = hash.digest("hex");
  }
  return {
    isGit: true,
    worktreePath,
    worktreeKind:
      path.resolve(worktreePath, common.trim()) === path.join(worktreePath, ".git")
        ? "main-checkout"
        : "external-worktree",
    branch: branch.trim(),
    headSha: head.trim(),
    headShort: head.trim().slice(0, 8),
    dirty: dirtyFiles.length > 0,
    stagedCount: dirtyFiles.filter((row) => row[0] !== " " && row[0] !== "?").length,
    unstagedCount: dirtyFiles.filter((row) => row[1] !== " " && row[1] !== "?").length,
    dirtyCount: dirtyFiles.length,
    dirtyFiles,
    untrackedCount: dirtyFiles.filter((x) => x.startsWith("?? ")).length,
    repositories,
    patchDigest,
  };
});

export function resolveWorkspace(worktreePath: string | null, workspaceRoot: string | undefined) {
  return worktreePath ?? workspaceRoot;
}

export function eligibleForHandoff(
  thread: Pick<
    OrchestrationV2ThreadShell,
    "lineage" | "creationSource" | "handoff" | "linkOrigin" | "archivedAt"
  >,
) {
  return (
    thread.archivedAt == null &&
    thread.handoff?.state !== "departing" &&
    thread.handoff?.state !== "departed" &&
    !isProviderNativeSubagentThread(thread) &&
    !(thread.linkOrigin && linkOriginIsFenced(thread.linkOrigin))
  );
}
export function checkoutKind(kind: string, t3: boolean, orca: boolean) {
  return kind === "external-worktree" ? (t3 ? "t3-managed" : orca ? "orca-managed" : kind) : kind;
}
const decodeOrcaCheckout = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      ok: Schema.Literal(true),
      result: Schema.Struct({
        worktree: Schema.Struct({
          id: Schema.String,
          address: Schema.Struct({ worktree: Schema.String }),
        }),
      }),
    }),
  ),
);
export const makeSnapshotReader = Effect.gen(function* () {
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcs = yield* VcsProcess;
  const managed = yield* makeIsManagedWorktreePath;
  const config = yield* ServerConfig;
  const read = Effect.fn("OrcaHandoff.read")(function* (threadId: ThreadId, execute: boolean) {
    const records = yield* projections.getThreadRecords(
      threadId,
      ["runs", "messages", "plans", "turnItems", "runtimeRequests"],
      {
        turnItemTypes: execute ? ["user_message"] : [],
        runtimeRequestStatuses: ["pending"],
        messageRoles: execute ? ["user", "assistant"] : [],
      },
    );
    const { thread } = records;
    if (thread.deletedAt !== null || !eligibleForHandoff(thread))
      return yield* handoffError("Thread is unavailable.");
    const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
    const workspacePath = resolveWorkspace(thread.worktreePath, project?.workspaceRoot);
    if (!workspacePath) return yield* handoffError("Missing project workspace.");
    const inspected = yield* inspectGit(workspacePath, execute).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(VcsProcess, vcs),
    );
    const t3 =
      inspected.worktreeKind === "external-worktree" && (yield* managed(inspected.worktreePath));
    const orca =
      !t3 && inspected.worktreeKind === "external-worktree"
        ? yield* vcs
            .run({
              command: "orca",
              operation: "OrcaHandoff.worktree",
              cwd: config.stateDir,
              args: ["worktree", "show", "--worktree", "path:" + inspected.worktreePath, "--json"],
              timeoutMs: 4000,
            })
            .pipe(
              Effect.flatMap((r) => decodeOrcaCheckout(r.stdout)),
              Effect.map((r) => r.result.worktree),
              Effect.orElseSucceed(() => null),
            )
        : null;
    const git = {
      ...inspected,
      worktreeKind: checkoutKind(inspected.worktreeKind, t3, !!orca),
      ...(orca ? { orcaWorktree: { id: orca.id, address: orca.address.worktree } } : {}),
    };
    const shell = yield* projections.getThreadShell(threadId);
    if (
      !shell ||
      !eligibleForHandoff(shell) ||
      shell.projectId !== thread.projectId ||
      shell.worktreePath !== thread.worktreePath
    )
      return yield* handoffError("Thread workspace changed.");
    return {
      schemaVersion: 1 as const,
      snapshotCoverage: {
        patchIncludesTrackedBinary: git.isGit,
        untrackedContentIncluded: false,
        indexBoundaryPreserved: false,
        submodulesCovered: false,
        omissions: ["untracked contents", "index boundary", "submodule internals"],
      },
      sourceRef: { threadId, projectId: thread.projectId },
      workspacePath,
      thread: {
        threadId,
        title: thread.title,
        worktreePath: thread.worktreePath,
        providerInstanceId: thread.providerInstanceId,
        model: thread.modelSelection.model,
        itemCount: shell.itemCount,
      },
      ...contextFacts(records),
      ...writerFacts(records, shell),
      issues: thread.issues ?? [],
      pullRequests:
        thread.pullRequests ?? (thread.linkedPullRequest ? [thread.linkedPullRequest] : []),
      git,
      repositories: [
        {
          relativePath: ".",
          checkoutHead: git.headSha,
          dirty: git.dirty,
          untrackedCount: git.untrackedCount,
        },
        ...git.repositories,
      ],
      resourceClaims: Array<{ resource: string; mode: "read" | "write" }>(),
    };
  });
  return read;
});
export type SnapshotFacts = Effect.Success<ReturnType<Effect.Success<typeof makeSnapshotReader>>>;
export type TargetRef = {
  botId: string;
  botName: string;
  laneId: string | null;
  laneSlug: string | null;
  laneName: string | null;
};
export type HandoffSnapshotV1 = SnapshotFacts & { targetRef: TargetRef; note: string };
