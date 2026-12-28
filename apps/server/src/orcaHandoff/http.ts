import * as NodeOS from "node:os";
import {
  AuthFilesystemReadScope,
  AuthFilesystemWriteScope,
  AuthSourceControlWriteScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
} from "@t3tools/contracts/auth";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import {
  EnvironmentHttpApi,
  EnvironmentInternalError,
  OrcaHandoffBotOption,
  OrcaHandoffLaneOption,
  type OrcaHandoffExecuteRequest,
  type OrcaHandoffExecuteResponse,
  type OrcaHandoffOptionsRequest,
  type OrcaHandoffOptionsResponse,
} from "@t3tools/contracts/environmentHttp";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Config from "effect/Config";
import * as Clock from "effect/Clock";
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
import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import {
  handoffError,
  encodeJson,
  digest,
  makeSnapshotReader,
  type SnapshotFacts,
  type TargetRef,
} from "./OrcaHandoffSnapshot.ts";
import { makeObservation } from "./OrcaHandoffObservation.ts";
import { makeReturn, makeIsolation } from "./OrcaHandoffReturn.ts";
import { makeStore, type HandoffRecordV1 } from "./OrcaHandoffStore.ts";

const decodeRouting = Schema.decodeUnknownEffect(
  Schema.Struct({
    target: Schema.Struct({
      botId: Schema.String,
      botName: Schema.String,
      laneId: Schema.NullOr(Schema.String),
      laneName: Schema.NullOr(Schema.String),
      laneSlug: Schema.NullOr(Schema.String),
      matchReason: Schema.NullOr(Schema.String),
    }),
    orca: Schema.Struct({
      availableBots: Schema.Array(OrcaHandoffBotOption),
      availableLanes: Schema.Array(OrcaHandoffLaneOption),
    }),
  }),
);
const decodeJson = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);
function internal(cause: unknown) {
  return new EnvironmentInternalError({
    code: "internal_error",
    reason: "internal_error",
    detail: cause instanceof Error ? cause.message : String(cause),
    traceId: "orca-handoff",
  });
}

export function receiptUpdate(
  row: HandoffRecordV1,
  result: Record<string, unknown>,
  timingsMs: Record<string, number>,
): HandoffRecordV1 {
  const legacySource = "t3:" + row.sourceRef.threadId;
  const expectedSource =
    legacySource.length <= 128 ? legacySource : "t3:sha256:" + digest(legacySource);
  const matches =
    result.operationId === row.operationId &&
    result.requestKey === row.requestKey &&
    result.operationDigest === row.operationDigest &&
    result.handoffId === row.handoffId;
  const uid = typeof result.itemUid === "string" ? result.itemUid : null;
  const number =
    typeof result.itemNumber === "number" &&
    Number.isSafeInteger(result.itemNumber) &&
    result.itemNumber > 0
      ? result.itemNumber
      : null;
  const eventId = typeof result.lastEventId === "number" ? result.lastEventId : null;
  if (
    matches &&
    result.ok === true &&
    result.phase === "SUBMITTED" &&
    uid &&
    number &&
    result.sourceId === expectedSource &&
    (!row.confirmed || row.confirmed.itemUid === uid)
  ) {
    return {
      ...row,
      phase: "SUBMITTED",
      itemUid: uid,
      itemNumber: number,
      itemVersion: typeof result.itemVersion === "number" ? result.itemVersion : null,
      lastEventId: eventId,
      failureCode: null,
      timingsMs,
      confirmed: {
        itemUid: uid,
        botId: row.targetRef.botId,
        laneId: row.targetRef.laneId,
        sourceId: expectedSource,
        lastEventId: eventId,
        operationDigest: row.operationDigest,
        requestKey: row.requestKey,
      },
    };
  }
  const blocked =
    matches &&
    result.ok === false &&
    result.phase === "BLOCKED" &&
    typeof result.failureCode === "string" &&
    result.failureCode !== "OUTCOME_UNKNOWN";
  return {
    ...row,
    phase: blocked ? "BLOCKED" : "RECONCILING",
    timingsMs,
    itemUid: row.itemUid ?? (matches ? uid : null),
    lastEventId: (matches ? eventId : null) ?? row.lastEventId,
    failureCode:
      matches && typeof result.failureCode === "string" ? result.failureCode : "OUTCOME_UNKNOWN",
  };
}

export function stdinRequest(
  snapshot: Record<string, unknown>,
  record: HandoffRecordV1,
  retry: boolean,
) {
  const { handoffId, operationId, requestKey, operationDigest, snapshotDigest, confirmed } = record;
  return {
    ...snapshot,
    snapshotDigest,
    operation: { handoffId, operationId, requestKey, operationDigest, previous: confirmed, retry },
  };
}

export const makeBridge = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = yield* HostProcess.Platform;
  const script =
    (yield* Config.String("T3_ORCA_HANDOFF_SCRIPT").pipe(
      Config.withDefault(""),
      Effect.orDie,
    )).trim() || path.join(NodeOS.homedir(), ".orca", "tools", "t3-handoff", "t3_handoff.py");
  const call = Effect.fn("OrcaHandoff.bridge")(
    function* (
      command: "bridge-options" | "submit-snapshot" | "inspect-item" | "request-return",
      input: unknown,
    ) {
      if (!(yield* fs.exists(script)))
        return yield* handoffError("Local Orca handoff script not found.");
      const handle = yield* spawner.spawn(
        ChildProcess.make(
          platform === "win32" ? "python" : "python3",
          [script, command, "--json"],
          {
            extendEnv: true,
            env: { PYTHONUTF8: "1", PYTHONIOENCODING: "utf-8" },
            stdin: Stream.encodeText(Stream.make(yield* encodeJson(input))),
          },
        ),
      );
      const [output] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.runDrain(handle.stderr),
          handle.exitCode,
        ],
        { concurrency: 3 },
      );
      return yield* decodeJson(output.trim());
    },
    Effect.scoped,
    (effect, command) =>
      effect.pipe(Effect.timeout(command === "bridge-options" ? "25 seconds" : "80 seconds")),
  );
  const routes = Effect.fn("OrcaHandoff.routes")(function* (
    facts: SnapshotFacts,
    bot?: string,
    lane?: string,
  ) {
    const raw = yield* call("bridge-options", {
      bot,
      lane,
      context: [facts.thread.title, facts.git.branch, facts.workspacePath].join(" "),
    });
    if (raw.ok !== true)
      return yield* handoffError(
        typeof raw.error === "string" ? raw.error : "Orca bridge unavailable.",
      );
    return yield* decodeRouting(raw);
  });
  return { routes, call, submit: (payload: unknown) => call("submit-snapshot", payload) };
});

export const makeService = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const store = yield* makeStore(config.stateDir);
  const read = yield* makeSnapshotReader;
  const bridge = yield* makeBridge;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const observation = makeObservation(store, bridge.call);
  const returnOne = makeReturn(store, observation, yield* makeIsolation);
  const busy = new Set<string>();
  const options = Effect.fn("OrcaHandoff.options")(function* (input: OrcaHandoffOptionsRequest) {
    const facts = yield* read(input.threadId, false);
    const row = yield* store.latest(input.threadId);
    const { git, writerState } = facts;
    const routing = yield* bridge
      .routes(facts, input.bot ?? row?.confirmed?.botId ?? row?.targetRef.botId)
      .pipe(Effect.result);
    const target = routing._tag === "Success" ? routing.success.target : null;
    const orca = routing._tag === "Success" ? routing.success.orca : null;
    const dirtySubmoduleCount = git.repositories.filter((r) => r.dirty).length;
    return {
      available: !!target,
      reason: routing._tag === "Failure" ? routing.failure.message : null,
      threadTitle: facts.thread.title,
      writerState: writerState.state,
      safeImmediateWrite: writerState.safeImmediateWrite,
      writerReasons: writerState.reasons,
      worktreeKind: git.worktreeKind,
      worktreePath: git.worktreePath,
      branch: git.branch,
      headShort: git.headShort,
      dirtyCount: git.dirtyCount,
      untrackedCount: git.untrackedCount,
      dirtySubmoduleCount,
      partialSnapshot:
        !git.isGit ||
        git.dirty ||
        git.repositories.some((r) => r.dirty || !r.initialized || r.metadataMismatch),
      selectedBotId: target?.botId ?? null,
      selectedBotName: target?.botName ?? null,
      selectedLaneSlug:
        (target?.botId === row?.targetRef.botId ? row?.targetRef.laneSlug : null) ??
        target?.laneSlug ??
        null,
      selectedLaneName:
        (target?.botId === row?.targetRef.botId ? row?.targetRef.laneName : null) ??
        target?.laneName ??
        null,
      matchReason: target?.matchReason ?? null,
      bots: orca?.availableBots ?? [],
      lanes: orca?.availableLanes ?? [],
      current: row
        ? {
            itemNumber: row.itemNumber,
            phase: row.phase,
            failureCode: row.failureCode,
            botName: row.targetRef.botName,
            laneSlug: row.targetRef.laneSlug,
            revision: row.revision,
          }
        : null,
    } satisfies OrcaHandoffOptionsResponse;
  });
  const executeOne = Effect.fn("OrcaHandoff.execute")(function* (input: OrcaHandoffExecuteRequest) {
    const started = yield* Clock.currentTimeMillis;
    const { threadId } = input;
    const prior = yield* store.latest(threadId);
    if (prior?.returnRequestKey)
      return yield* handoffError("Return already requested. Open or retry the isolated return.");
    const recovering = prior?.phase === "RECONCILING" || prior?.phase === "PREPARING";
    if (input.revision !== undefined && input.revision !== (prior?.revision ?? 0))
      return yield* handoffError("Handoff changed. Refresh before retrying.");
    const facts = yield* read(threadId, !recovering);
    if (recovering && prior.sourceRef.projectId !== facts.sourceRef.projectId)
      return yield* handoffError("Cannot replay a handoff from another project.");
    let target: TargetRef;

    if (recovering) target = prior.targetRef;
    else {
      const routing = yield* bridge.routes(
        facts,
        input.bot ?? prior?.targetRef.botId,
        input.lane ?? prior?.targetRef.laneSlug ?? undefined,
      );
      target = routing.target;
      if (
        prior?.confirmed &&
        (target.botId !== prior.confirmed.botId || target.laneId !== prior.confirmed.laneId)
      )
        return {
          ok: false,
          phase: "BLOCKED",
          failureCode: "conflict_lane_mismatch",
          detail: "Choose the original bot and lane.",
          reusedExisting: false,
          action: "blocked",
          handoffId: prior.handoffId,
          itemNumber: prior.itemNumber,
          botName: prior.targetRef.botName,
          laneSlug: prior.targetRef.laneSlug,
          laneName: prior.targetRef.laneName,
          handoffFile: "",
          preTakeoverPatch: null,
          writerState: facts.writerState.state,
          settled: false,
          settledDetail: null,
        } satisfies OrcaHandoffExecuteResponse;
    }
    const { record, snapshot, retry } = yield* store.prepare(
      threadId,
      prior,
      recovering ? null : { ...facts, targetRef: target, note: input.note?.trim() ?? "" },
    );
    const prepared = yield* Clock.currentTimeMillis;
    const request = stdinRequest(snapshot, record, retry);
    const raw: Record<string, unknown> = yield* bridge
      .submit(request)
      .pipe(Effect.orElseSucceed(() => ({})));
    const done = yield* Clock.currentTimeMillis;
    const final = yield* store.save(
      receiptUpdate(record, raw, {
        prepare: prepared - started,
        bridge: done - prepared,
        total: done - started,
      }),
    );
    const ok = final.phase === "SUBMITTED";
    let settled = false;
    if (ok && input.settle && !retry && facts.writerState.safeImmediateWrite) {
      settled = yield* Effect.gen(function* () {
        const current = yield* projections.getThreadShell(threadId);
        if (
          !current ||
          current.activeRunId !== null ||
          current.pendingRuntimeRequest ||
          current.pendingBackgroundTasks?.length !== 0 ||
          current.runningSubagentCount ||
          current.activityRunStatus ||
          current.handoffBlocked
        )
          return false;
        yield* orchestrator.dispatch({
          type: "thread.auto-settle",
          threadId,
          commandId: CommandId.make("orca-handoff:" + record.operationId),
          snapshotAt: current.updatedAt,
        });
        return true;
      }).pipe(Effect.orElseSucceed(() => false));
    }
    return {
      ok,
      phase: final.phase,
      failureCode: final.failureCode,
      detail: typeof raw.error === "string" ? raw.error : null,
      reusedExisting: ok && raw.reusedExisting === true,
      action:
        typeof raw.action === "string"
          ? raw.action
          : final.phase === "BLOCKED"
            ? "blocked"
            : "reconciling",
      handoffId: record.handoffId,
      itemNumber: final.itemNumber,
      botName: target.botName,
      laneSlug: target.laneSlug,
      laneName: target.laneName,
      handoffFile: typeof raw.handoffFile === "string" ? raw.handoffFile : "",
      preTakeoverPatch: typeof raw.preTakeoverPatch === "string" ? raw.preTakeoverPatch : null,
      writerState: facts.writerState.state,
      settled,
      settledDetail: input.settle && !settled ? "Thread was not settled." : null,
    } satisfies OrcaHandoffExecuteResponse;
  });
  function exclusive<A, E, I extends { threadId: string }>(
    action: (input: I) => Effect.Effect<A, E>,
  ) {
    return Effect.fn("OrcaHandoff.exclusive")(function* (input: I) {
      if (busy.has(input.threadId)) return yield* handoffError("Handoff already in progress.");
      busy.add(input.threadId);
      return yield* action(input).pipe(
        Effect.ensuring(Effect.sync(() => busy.delete(input.threadId))),
      );
    });
  }
  const refresh = exclusive(
    (input: { threadId: OrcaHandoffExecuteRequest["threadId"]; files: boolean }) =>
      observation.status({ ...input, refresh: true }, input.files),
  );
  return {
    options,
    execute: exclusive(executeOne),
    returnToT3: exclusive(returnOne),
    refresh,
    status: observation.status,
  };
});

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "orcaHandoff",
  Effect.fnUntraced(function* (handlers) {
    const service = yield* makeService;
    return handlers
      .handle(
        "status",
        Effect.fn("environment.orcaHandoff.status")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const files = session.scopes.has(AuthFilesystemReadScope);
          return yield* (
            args.payload.refresh
              ? service.refresh({ threadId: args.payload.threadId, files })
              : service.status(args.payload, files)
          ).pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      )
      .handle(
        "returnToT3",
        Effect.fn("environment.orcaHandoff.returnToT3")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          yield* requireEnvironmentScope(AuthFilesystemWriteScope);
          yield* requireEnvironmentScope(AuthSourceControlWriteScope);
          return yield* service
            .returnToT3(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      )
      .handle(
        "options",
        Effect.fn("environment.orcaHandoff.options")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* service
            .options(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      )
      .handle(
        "execute",
        Effect.fn("environment.orcaHandoff.execute")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* service
            .execute(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      );
  }),
);
