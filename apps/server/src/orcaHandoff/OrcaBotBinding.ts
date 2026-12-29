import * as NodeOS from "node:os";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type { ProviderAdapterRuntimeOrcaBotBinding } from "@t3tools/provider-core/server/ProviderAdapter";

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

function normPath(path: Path.Path, value: string, isWin32: boolean): string {
  const resolved = path.resolve(value).replaceAll("/", "\\").replace(/\\+$/, "");
  return isWin32 ? resolved.toLowerCase() : resolved;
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
  const dotGit = path.join(workspaceRoot, ".git");
  const raw = yield* fs.readFileString(dotGit).pipe(Effect.orElseSucceed(() => ""));
  if (!raw.startsWith("gitdir:")) return undefined;
  const rawGitDir = raw.slice("gitdir:".length).trim();
  const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(workspaceRoot, rawGitDir);
  const commonRaw = yield* fs
    .readFileString(path.join(gitDir, "commondir"))
    .pipe(Effect.orElseSucceed(() => ""));
  const commonDir = commonRaw.trim()
    ? path.isAbsolute(commonRaw.trim())
      ? commonRaw.trim()
      : path.resolve(gitDir, commonRaw.trim())
    : gitDir;
  return path.basename(commonDir).toLowerCase() === ".git" ? path.dirname(commonDir) : undefined;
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
    const candidates = new Set([normPath(path, input.workspaceRoot, isWin32)]);
    const commonRoot = yield* resolveGitCommonRoot(fs, path, input.workspaceRoot);
    if (commonRoot) candidates.add(normPath(path, commonRoot, isWin32));
    for (const [key, entry] of Object.entries(data.projects)) {
      if (candidates.has(normPath(path, key, isWin32))) {
        projectEntry = entry;
        break;
      }
      if (entry.workspaceRoot && candidates.has(normPath(path, entry.workspaceRoot, isWin32))) {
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

const decodeJsonRecord = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
const encodeUnknownJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

/**
 * Optional stdin bridge helper for MCP handlers that may run inside harnesses without FS/Spawner.
 */
export const callOrcaHandoffBridgeOptional = Effect.fn("OrcaBotBinding.bridgeOptional")(function* (
  command: "binding-get" | "binding-set" | "submit-digest",
  input: unknown,
) {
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
  const script =
    (yield* Config.String("T3_ORCA_HANDOFF_SCRIPT").pipe(
      Config.withDefault(""),
      Effect.orDie,
    )).trim() ||
    pathOpt.value.join(NodeOS.homedir(), ".orca", "tools", "t3-handoff", "t3_handoff.py");
  if (!(yield* fsOpt.value.exists(script).pipe(Effect.orElseSucceed(() => false)))) {
    return yield* Effect.fail("Local Orca handoff script not found.");
  }
  const encoded = yield* encodeUnknownJson(input).pipe(
    Effect.mapError((err) => (err instanceof Error ? err.message : String(err))),
  );
  const handle = yield* spawnerOpt.value
    .spawn(
      ChildProcess.make(
        platformOpt.value === "win32" ? "python" : "python3",
        [script, command, "--json"],
        {
          extendEnv: true,
          env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
          stdin: Stream.encodeText(Stream.make(encoded)),
        },
      ),
    )
    .pipe(Effect.mapError((err) => (err instanceof Error ? err.message : String(err))));
  const [output] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(handle.stdout)),
      Stream.runDrain(handle.stderr),
      handle.exitCode,
    ],
    { concurrency: 3 },
  ).pipe(Effect.mapError((err) => (err instanceof Error ? err.message : String(err))));
  return yield* decodeJsonRecord(output.trim()).pipe(
    Effect.mapError((err) => (err instanceof Error ? err.message : String(err))),
  );
}, Effect.scoped);
