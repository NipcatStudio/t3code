import * as NodeOS from "node:os";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { ProviderAdapterRuntimeOrcaBotBinding } from "@t3tools/provider-core/server/ProviderAdapter";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrcaBotDigestRequest,
  OrcaBotDigestResponse,
} from "@t3tools/contracts/environmentHttp";

const BindingEntrySchema = Schema.Struct({
  botId: Schema.String,
  botName: Schema.String,
  laneId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  laneSlug: Schema.optionalKey(Schema.NullOr(Schema.String)),
  laneName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
  workspaceRoot: Schema.optionalKey(Schema.NullOr(Schema.String)),
  projectId: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const ThreadBindingSchema = Schema.Struct({
  mode: Schema.Literals(["bound", "disabled"]),
  botId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  botName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  laneId: Schema.optionalKey(Schema.NullOr(Schema.String)),
  laneSlug: Schema.optionalKey(Schema.NullOr(Schema.String)),
  laneName: Schema.optionalKey(Schema.NullOr(Schema.String)),
  updatedAt: Schema.optionalKey(Schema.NullOr(Schema.String)),
});

const BindingsFileSchema = Schema.Struct({
  schemaVersion: Schema.Literal(1),
  projects: Schema.Record(Schema.String, BindingEntrySchema),
  threads: Schema.Record(Schema.String, ThreadBindingSchema),
});

const decodeBindings = Schema.decodeUnknownOption(Schema.fromJsonString(BindingsFileSchema));

export interface ResolvedLocalOrcaBotBinding {
  readonly effectiveMode: "bound" | "disabled" | "unbound";
  readonly threadMode: "bound" | "disabled" | "inherit";
  readonly source: "thread" | "project" | "none";
  readonly binding: ProviderAdapterRuntimeOrcaBotBinding | undefined;
}

const UNBOUND: ResolvedLocalOrcaBotBinding = {
  effectiveMode: "unbound",
  threadMode: "inherit",
  source: "none",
  binding: undefined,
};

export function normalizeBindingPath(path: Path.Path, value: string, isWin32: boolean): string {
  const resolved = path.resolve(value);
  if (isWin32) {
    return resolved.replaceAll("/", "\\").replace(/\\+$/, "").toLowerCase();
  }
  return resolved === "/" ? "/" : resolved.replace(/\/+$/, "");
}

function isLocalBotRef(botId: string, botName: string): boolean {
  return (
    botId.trim().length > 0 &&
    botName.trim().length > 0 &&
    !botId.includes(":") &&
    !botName.includes(":")
  );
}

const resolveGitCommonRoot = Effect.fn("OrcaBotBinding.gitCommonRoot")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  workspaceRoot: string,
) {
  let current = path.resolve(workspaceRoot);
  for (let depth = 0; depth < 32; depth += 1) {
    const dotGit = path.join(current, ".git");
    const stat = yield* fs.stat(dotGit).pipe(Effect.orElseSucceed(() => null));
    if (stat !== null) {
      if (stat.type === "Directory") {
        return current;
      }
      const raw = yield* fs.readFileString(dotGit).pipe(Effect.orElseSucceed(() => ""));
      if (!raw.startsWith("gitdir:")) return undefined;
      const rawGitDir = raw.slice("gitdir:".length).trim();
      const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(current, rawGitDir);
      const commonRaw = yield* fs
        .readFileString(path.join(gitDir, "commondir"))
        .pipe(Effect.orElseSucceed(() => ""));
      const commonDir = commonRaw.trim()
        ? path.isAbsolute(commonRaw.trim())
          ? commonRaw.trim()
          : path.resolve(gitDir, commonRaw.trim())
        : gitDir;
      return path.basename(commonDir).toLowerCase() === ".git"
        ? path.dirname(commonDir)
        : undefined;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return undefined;
});

/**
 * Pure local reader for `~/.orca/handoffs/bindings.json` (never spawns Python).
 * Uses `Effect.serviceOption` so callers without FS/Path stay isolated.
 */
export const resolveLocalOrcaBotBinding = Effect.fn("OrcaBotBinding.resolve")(function* (input: {
  readonly threadId: string;
  readonly projectId?: string | null | undefined;
  readonly workspaceRoot?: string | null | undefined;
  readonly bindingsPath?: string | undefined;
}): Effect.fn.Return<ResolvedLocalOrcaBotBinding> {
  const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
  const pathOpt = yield* Effect.serviceOption(Path.Path);
  if (Option.isNone(fsOpt) || Option.isNone(pathOpt)) return UNBOUND;
  const fs = fsOpt.value;
  const path = pathOpt.value;
  const platformOpt = yield* Effect.serviceOption(HostProcess.Platform);
  const isWin32 = Option.isSome(platformOpt) && platformOpt.value === "win32";
  const envDir = (yield* Config.String("T3_ORCA_HANDOFF_DIR").pipe(
    Config.withDefault(""),
    Effect.orDie,
  )).trim();
  const filePath =
    input.bindingsPath ??
    path.join(envDir || path.join(NodeOS.homedir(), ".orca", "handoffs"), "bindings.json");
  const text = yield* fs.readFileString(filePath).pipe(Effect.orElseSucceed(() => ""));
  if (!text) return UNBOUND;
  const decoded = decodeBindings(text);
  if (Option.isNone(decoded)) return UNBOUND;
  const data = decoded.value;

  const threadEntry = data.threads[input.threadId];
  if (threadEntry?.mode === "disabled") {
    return {
      effectiveMode: "disabled",
      threadMode: "disabled",
      source: "thread",
      binding: undefined,
    };
  }
  if (
    threadEntry?.mode === "bound" &&
    threadEntry.botId &&
    threadEntry.botName &&
    isLocalBotRef(threadEntry.botId, threadEntry.botName)
  ) {
    return {
      effectiveMode: "bound",
      threadMode: "bound",
      source: "thread",
      binding: {
        botId: threadEntry.botId,
        botName: threadEntry.botName,
        laneSlug: threadEntry.laneSlug ?? null,
        laneName: threadEntry.laneName ?? null,
        source: "thread",
      },
    };
  }

  let projectEntry =
    input.projectId && input.projectId in data.projects
      ? data.projects[input.projectId]
      : undefined;
  if (!projectEntry && input.projectId) {
    projectEntry = Object.values(data.projects).find(
      (entry) => entry.projectId === input.projectId,
    );
  }
  if (!projectEntry && input.workspaceRoot) {
    const candidates = new Set([normalizeBindingPath(path, input.workspaceRoot, isWin32)]);
    const commonRoot = yield* resolveGitCommonRoot(fs, path, input.workspaceRoot);
    if (commonRoot) candidates.add(normalizeBindingPath(path, commonRoot, isWin32));
    for (const [key, entry] of Object.entries(data.projects)) {
      if (candidates.has(normalizeBindingPath(path, key, isWin32))) {
        projectEntry = entry;
        break;
      }
      if (
        entry.workspaceRoot &&
        candidates.has(normalizeBindingPath(path, entry.workspaceRoot, isWin32))
      ) {
        projectEntry = entry;
        break;
      }
    }
  }

  if (projectEntry && isLocalBotRef(projectEntry.botId, projectEntry.botName)) {
    return {
      effectiveMode: "bound",
      threadMode: "inherit",
      source: "project",
      binding: {
        botId: projectEntry.botId,
        botName: projectEntry.botName,
        laneSlug: projectEntry.laneSlug ?? null,
        laneName: projectEntry.laneName ?? null,
        source: "project",
      },
    };
  }

  return UNBOUND;
});

export type OrcaHandoffBridgeCommand =
  | "bridge-options"
  | "submit-snapshot"
  | "inspect-item"
  | "request-return"
  | "binding-get"
  | "binding-set"
  | "submit-digest";

export interface OrcaBridgeExecResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly data: Record<string, unknown> | null;
}

const decodeJsonRecord = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Shared timeout-bounded stdin runner for `t3_handoff.py` used by HTTP, Reactor, and MCP.
 */
export const runOrcaHandoffBridge = Effect.fn("OrcaBotBinding.runBridge")(
  function* (
    deps: {
      readonly fs: FileSystem.FileSystem;
      readonly path: Path.Path;
      readonly spawner: ChildProcessSpawner.ChildProcessSpawner["Service"];
      readonly platform: NodeJS.Platform;
      readonly script?: string | undefined;
    },
    command: OrcaHandoffBridgeCommand,
    input: unknown,
  ): Effect.fn.Return<OrcaBridgeExecResult, string, Scope.Scope> {
    const script =
      deps.script?.trim() ||
      (yield* Config.String("T3_ORCA_HANDOFF_SCRIPT").pipe(
        Config.withDefault(""),
        Effect.orDie,
      )).trim() ||
      deps.path.join(NodeOS.homedir(), ".orca", "tools", "t3-handoff", "t3_handoff.py");
    if (!(yield* deps.fs.exists(script).pipe(Effect.orElseSucceed(() => false)))) {
      return yield* Effect.fail("Local Orca handoff script not found.");
    }
    const encoded = yield* encodeUnknownJson(input).pipe(
      Effect.mapError((err) => (err instanceof Error ? err.message : String(err))),
    );
    const handle = yield* deps.spawner
      .spawn(
        ChildProcess.make(
          deps.platform === "win32" ? "python" : "python3",
          [script, command, "--json"],
          {
            extendEnv: true,
            env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
            stdin: Stream.encodeText(Stream.make(encoded)),
          },
        ),
      )
      .pipe(Effect.mapError((err) => (err instanceof Error ? err.message : String(err))));
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        Stream.mkString(Stream.decodeText(handle.stdout)),
        Stream.mkString(Stream.decodeText(handle.stderr)),
        handle.exitCode,
      ],
      { concurrency: 3 },
    ).pipe(Effect.mapError((err) => (err instanceof Error ? err.message : String(err))));
    const trimmed = stdout.trim();
    const decoded = trimmed ? decodeJsonRecord(trimmed) : Option.none();
    return {
      exitCode: Number(exitCode),
      stdout: trimmed,
      stderr: stderr.trim(),
      data: Option.isSome(decoded) ? decoded.value : null,
    };
  },
  Effect.scoped,
  (effect, _deps, command) =>
    effect.pipe(
      Effect.timeout(
        command === "bridge-options" || command === "binding-get" ? "25 seconds" : "80 seconds",
      ),
      Effect.mapError((err) => (typeof err === "string" ? err : String(err))),
    ),
);

/**
 * Shared locked digest service so HTTP, Settle Reactor, and MCP `t3_orcabot_sync` serialize
 * against the exact same `OrcaHandoffStore` per-thread lock.
 */
export interface OrcaHandoffDigestServiceShape {
  readonly digest: (
    input: OrcaBotDigestRequest & { readonly threadId: ThreadId },
  ) => Effect.Effect<OrcaBotDigestResponse, string>;
}

export class OrcaHandoffDigestService extends Context.Service<
  OrcaHandoffDigestService,
  OrcaHandoffDigestServiceShape
>()("t3/orcaHandoff/OrcaBotBinding/OrcaHandoffDigestService") {}

/**
 * Shared failure message priority: `error -> failureCode -> stderr -> exitCode`.
 */
export function formatOrcaBridgeError(
  command: OrcaHandoffBridgeCommand,
  exec: Pick<OrcaBridgeExecResult, "exitCode" | "stderr" | "data">,
): string {
  return (
    (typeof exec.data?.error === "string" && exec.data.error) ||
    (typeof exec.data?.failureCode === "string" && exec.data.failureCode) ||
    exec.stderr ||
    `Orca bridge ${command} failed (exit ${exec.exitCode}).`
  );
}

/**
 * Optional strict bridge helper for MCP handlers running outside the full server layer.
 */
export const callOrcaHandoffBridgeStrictOptional = Effect.fn("OrcaBotBinding.bridgeStrictOptional")(
  function* (command: "binding-get" | "binding-set" | "submit-digest", input: unknown) {
    const fsOpt = yield* Effect.serviceOption(FileSystem.FileSystem);
    const pathOpt = yield* Effect.serviceOption(Path.Path);
    const spawnerOpt = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner);
    const platformOpt = yield* Effect.serviceOption(HostProcess.Platform);
    if (
      Option.isNone(fsOpt) ||
      Option.isNone(pathOpt) ||
      Option.isNone(spawnerOpt) ||
      Option.isNone(platformOpt)
    ) {
      return yield* Effect.fail("Orca handoff bridge services are unavailable in this runtime.");
    }
    const exec = yield* runOrcaHandoffBridge(
      {
        fs: fsOpt.value,
        path: pathOpt.value,
        spawner: spawnerOpt.value,
        platform: platformOpt.value,
      },
      command,
      input,
    );
    if (exec.exitCode !== 0 || exec.data?.ok !== true) {
      return yield* Effect.fail(formatOrcaBridgeError(command, exec));
    }
    return exec.data;
  },
);
