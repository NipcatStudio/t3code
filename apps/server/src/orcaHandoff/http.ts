import * as NodeOS from "node:os";

import { AuthOrchestrationOperateScope, AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import {
  EnvironmentHttpApi,
  EnvironmentInternalError,
  type OrcaHandoffExecuteResponse,
  type OrcaHandoffOptionsResponse,
} from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";

const JsonObjectSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObjectOption = Schema.decodeUnknownOption(JsonObjectSchema);
const isEnvironmentInternalError = Schema.is(EnvironmentInternalError);

function makeInternalError(detail: string, traceId: string): EnvironmentInternalError {
  return new EnvironmentInternalError({
    code: "internal_error",
    reason: "internal_error",
    detail,
    traceId,
  });
}

function makeUnavailableOptions(reason: string): OrcaHandoffOptionsResponse {
  return {
    available: false,
    reason,
    threadTitle: null,
    writerState: null,
    safeImmediateWrite: false,
    writerReasons: [],
    worktreeKind: null,
    worktreePath: null,
    branch: null,
    headShort: null,
    dirtyCount: 0,
    selectedBotId: null,
    selectedBotName: null,
    selectedLaneSlug: null,
    selectedLaneName: null,
    matchReason: null,
    bots: [],
    lanes: [],
  };
}

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orcaHandoff",
  Effect.fnUntraced(function* (handlers) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;

    const resolveScriptPath = (): string => {
      const override = process.env.T3_ORCA_HANDOFF_SCRIPT?.trim();
      if (override) return override;
      return path.join(NodeOS.homedir(), ".orca", "tools", "t3-handoff", "t3_handoff.py");
    };

    const runPythonJson = (
      scriptPath: string,
      cliArgs: ReadonlyArray<string>,
      timeoutSeconds: number,
      traceId: string,
    ) =>
      Effect.scoped(
        Effect.gen(function* () {
          const pythonBin = platform === "win32" ? "python" : "python3";
          const handle = yield* spawner.spawn(
            ChildProcess.make(pythonBin, [scriptPath, ...cliArgs], {
              extendEnv: true,
              env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
            }),
          );
          const [stdout, stderr, exitCode] = yield* Effect.all(
            [
              Stream.mkString(Stream.decodeText(handle.stdout)),
              Stream.mkString(Stream.decodeText(handle.stderr)),
              handle.exitCode,
            ],
            { concurrency: 3 },
          );
          const trimmed = stdout.trim();
          if (trimmed.length > 0) {
            const parsed = decodeJsonObjectOption(trimmed);
            if (parsed._tag === "Some") {
              if (parsed.value.ok === false) {
                const detail =
                  typeof parsed.value.error === "string"
                    ? parsed.value.error
                    : "Orca handoff command reported failure.";
                return yield* makeInternalError(detail, traceId);
              }
              return parsed.value;
            }
          }
          const detail = stderr.trim() || `t3_handoff.py exited with code ${String(exitCode)}.`;
          return yield* makeInternalError(detail, traceId);
        }),
      ).pipe(
        Effect.timeout(Duration.seconds(timeoutSeconds)),
        Effect.mapError((cause) =>
          isEnvironmentInternalError(cause)
            ? cause
            : makeInternalError(cause instanceof Error ? cause.message : String(cause), traceId),
        ),
      );

    return handlers
      .handle(
        "options",
        Effect.fn("environment.orcaHandoff.options")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const scriptPath = resolveScriptPath();
          const exists = yield* fs.exists(scriptPath).pipe(Effect.orElseSucceed(() => false));
          if (!exists) {
            return makeUnavailableOptions(`Local handoff script not found: ${scriptPath}`);
          }
          const cliArgs = ["discover", "--thread", args.payload.threadId, "--json"];
          if (args.payload.bot?.trim()) {
            cliArgs.push("--bot", args.payload.bot.trim());
          }
          const raw = yield* runPythonJson(scriptPath, cliArgs, 25, "orca-handoff-options").pipe(
            traceLocalHandlerWork,
          );
          const orca = (raw.orca ?? {}) as Record<string, unknown>;
          if (typeof orca.error === "string" && orca.error.trim()) {
            return makeUnavailableOptions(orca.error);
          }
          const thread = (raw.thread ?? {}) as Record<string, unknown>;
          const git = (raw.git ?? {}) as Record<string, unknown>;
          const writer = (raw.writerState ?? {}) as Record<string, unknown>;
          const bot = (orca.bot ?? null) as Record<string, unknown> | null;
          const lane = (orca.lane ?? null) as Record<string, unknown> | null;
          const botsRaw = Array.isArray(orca.availableBots) ? orca.availableBots : [];
          const lanesRaw = Array.isArray(orca.availableLanes) ? orca.availableLanes : [];

          return {
            available: true,
            reason: null,
            threadTitle: typeof thread.title === "string" ? thread.title : null,
            writerState: typeof writer.state === "string" ? writer.state : null,
            safeImmediateWrite: writer.safeImmediateWrite === true,
            writerReasons: Array.isArray(writer.reasons)
              ? writer.reasons.filter((r): r is string => typeof r === "string")
              : [],
            worktreeKind: typeof git.worktreeKind === "string" ? git.worktreeKind : null,
            worktreePath: typeof git.worktreePath === "string" ? git.worktreePath : null,
            branch: typeof git.branch === "string" ? git.branch : null,
            headShort: typeof git.headShort === "string" ? git.headShort : null,
            dirtyCount:
              typeof git.dirtyCount === "number" &&
              Number.isFinite(git.dirtyCount) &&
              git.dirtyCount >= 0
                ? Math.trunc(git.dirtyCount)
                : 0,
            selectedBotId: typeof bot?.botId === "string" ? bot.botId : null,
            selectedBotName: typeof bot?.name === "string" ? bot.name : null,
            selectedLaneSlug: typeof lane?.slug === "string" ? lane.slug : null,
            selectedLaneName: typeof lane?.name === "string" ? lane.name : null,
            matchReason: typeof orca.matchReason === "string" ? orca.matchReason : null,
            bots: botsRaw
              .filter((b): b is Record<string, unknown> => typeof b === "object" && b !== null)
              .map((b) => ({
                botId: String(b.botId ?? ""),
                name: String(b.name ?? ""),
              }))
              .filter((b) => b.botId.length > 0 && b.name.length > 0),
            lanes: lanesRaw
              .filter((l): l is Record<string, unknown> => typeof l === "object" && l !== null)
              .map((l) => ({
                id: String(l.id ?? ""),
                slug: String(l.slug ?? ""),
                name: String(l.name ?? ""),
                purpose: typeof l.purpose === "string" ? l.purpose : null,
              }))
              .filter((l) => l.id.length > 0 && l.slug.length > 0),
          } satisfies OrcaHandoffOptionsResponse;
        }),
      )
      .handle(
        "execute",
        Effect.fn("environment.orcaHandoff.execute")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          const scriptPath = resolveScriptPath();
          const exists = yield* fs.exists(scriptPath).pipe(Effect.orElseSucceed(() => false));
          if (!exists) {
            return yield* makeInternalError(
              `Local handoff script not found: ${scriptPath}`,
              "orca-handoff-execute",
            );
          }
          const cliArgs = ["handoff", "--thread", args.payload.threadId, "--execute", "--json"];
          if (args.payload.bot?.trim()) {
            cliArgs.push("--bot", args.payload.bot.trim());
          }
          if (args.payload.lane?.trim()) {
            cliArgs.push("--lane", args.payload.lane.trim());
          }
          if (args.payload.note?.trim()) {
            cliArgs.push("--note", args.payload.note.trim());
          }
          if (args.payload.settle) {
            cliArgs.push("--settle");
          }
          const raw = yield* runPythonJson(scriptPath, cliArgs, 45, "orca-handoff-execute").pipe(
            traceLocalHandlerWork,
          );
          const target = (raw.target ?? {}) as Record<string, unknown>;
          const writer = (raw.writerState ?? {}) as Record<string, unknown>;
          const settledObj = (raw.settled ?? null) as Record<string, unknown> | null;
          const itemNumber =
            typeof raw.itemNumber === "number" && Number.isFinite(raw.itemNumber)
              ? raw.itemNumber
              : null;
          return {
            ok: raw.ok === true,
            action: typeof raw.action === "string" ? raw.action : "submit_intake",
            handoffId: typeof raw.handoffId === "string" ? raw.handoffId : "",
            itemNumber,
            botName: typeof target.botName === "string" ? target.botName : "OrcaBot",
            laneSlug: typeof target.laneSlug === "string" ? target.laneSlug : null,
            laneName: typeof target.laneName === "string" ? target.laneName : null,
            handoffFile: typeof raw.handoffFile === "string" ? raw.handoffFile : "",
            preTakeoverPatch:
              typeof raw.preTakeoverPatch === "string" ? raw.preTakeoverPatch : null,
            writerState: typeof writer.state === "string" ? writer.state : "unknown",
            settled: settledObj?.ok === true,
            settledDetail: typeof settledObj?.detail === "string" ? settledObj.detail : null,
          } satisfies OrcaHandoffExecuteResponse;
        }),
      );
  }),
);
