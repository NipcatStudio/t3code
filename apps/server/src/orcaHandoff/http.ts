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
  OrcaBotBindingGetRequest,
  OrcaBotBindingResponse,
  OrcaBotBindingSetRequest,
  OrcaBotDigestRequest,
  OrcaBotDigestResponse,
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
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import { ServerConfig } from "../config.ts";
import { OrchestratorV2 } from "../orchestration-v2/Orchestrator.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import * as Option from "effect/Option";
import {
  OrcaHandoffDigestService,
  formatOrcaBridgeError,
  runOrcaHandoffBridge,
  type OrcaHandoffBridgeCommand,
} from "./OrcaBotBinding.ts";
import {
  contextFacts,
  handoffError,
  digest,
  resolveWorkspace,
  makeSnapshotReader,
  type SnapshotFacts,
  type TargetRef,
} from "./OrcaHandoffSnapshot.ts";
import { makeObservation, statusView, type Store } from "./OrcaHandoffObservation.ts";
import { makeReturn, makeIsolation } from "./OrcaHandoffReturn.ts";
import {
  makeStore,
  PreparedWrite,
  alreadyConfirmed,
  hasPending,
  type HandoffRecordV1,
} from "./OrcaHandoffStore.ts";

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
    pendingOperation: row.pendingOperation
      ? { ...row.pendingOperation, stage: blocked ? "failed" : row.pendingOperation.stage }
      : null,
    lastAttemptError:
      matches && typeof result.failureCode === "string" ? result.failureCode : "OUTCOME_UNKNOWN",
    timingsMs,
    itemUid: row.itemUid ?? (matches ? uid : null),
    lastEventId: row.lastConfirmed
      ? row.lastEventId
      : ((matches ? eventId : null) ?? row.lastEventId),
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
    operation: {
      handoffId,
      operationId,
      requestKey,
      operationDigest,
      previous: confirmed,
      retry,
      stage: record.pendingOperation?.stage,
      preparedWrite: record.pendingOperation?.preparedWrite,
    },
  };
}

export function matchesPending(row: HandoffRecordV1, input: OrcaHandoffExecuteRequest) {
  const p = row.pendingOperation;
  return (
    !!p &&
    input.retryOriginal === true &&
    (input.bot === undefined || input.bot === p.target.botId || input.bot === p.target.botName) &&
    (input.lane === undefined ||
      input.lane === p.target.laneId ||
      input.lane === p.target.laneSlug) &&
    (input.note === undefined || input.note.trim() === p.note)
  );
}
const decodeWrite = Schema.decodeUnknownEffect(PreparedWrite);
export function makeDelivery<E>(
  store: Store,
  submit: (request: unknown) => Effect.Effect<Record<string, unknown>, E>,
) {
  return Effect.fn("OrcaHandoff.deliver")(function* (
    record: HandoffRecordV1,
    snapshot: Record<string, unknown>,
  ) {
    const pending = record.pendingOperation;
    if (!pending || pending.stage === "failed")
      return yield* handoffError("Missing pending operation.");
    const retry = pending.stage === "sent_unknown";
    const request = stdinRequest(snapshot, record, retry);
    if (!retry) {
      const preview = yield* submit({
        ...request,
        operation: { ...request.operation, prepareOnly: true },
      }).pipe(Effect.orElseSucceed(() => ({}) as Record<string, unknown>));
      if (preview.action !== "prepared") return { record, raw: preview };
      const plan = yield* decodeWrite(preview.preparedWrite);
      if (
        plan.payload.requestKey !== pending.requestKey ||
        plan.payload.botId !== pending.target.botId ||
        (plan.writeMethod === "post_comment" &&
          (!record.lastConfirmed ||
            plan.expectedVersion === null ||
            plan.expectedVersion !== plan.payload.expectedVersion ||
            plan.payload.itemNumber !== record.lastConfirmed.itemNumber)) ||
        (plan.writeMethod === "submit_intake" &&
          (record.confirmed || (plan.payload.laneId ?? null) !== pending.target.laneId))
      )
        return yield* handoffError("Prepared write identity mismatch.");
      record = yield* store.save({
        ...record,
        pendingOperation: {
          ...pending,
          stage: "sent_unknown",
          writeMethod: plan.writeMethod,
          expectedVersion: plan.expectedVersion,
          preparedWrite: plan,
        },
      });
    }
    const raw = yield* submit(stdinRequest(snapshot, record, retry)).pipe(
      Effect.orElseSucceed(() => ({}) as Record<string, unknown>),
    );
    return { record, raw };
  });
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
    )).trim() || undefined;
  const callRaw = (command: OrcaHandoffBridgeCommand, input: unknown) =>
    runOrcaHandoffBridge({ fs, path, spawner, platform, script }, command, input).pipe(
      Effect.mapError(handoffError),
    );
  const call = Effect.fn("OrcaHandoff.bridge")(function* (
    command: OrcaHandoffBridgeCommand,
    input: unknown,
  ) {
    const exec = yield* callRaw(command, input);
    if (exec.data !== null) {
      if (
        (command === "binding-get" || command === "binding-set") &&
        (exec.exitCode !== 0 || exec.data.ok !== true)
      ) {
        return yield* handoffError(formatOrcaBridgeError(command, exec));
      }
      return exec.data;
    }
    return yield* handoffError(
      exec.stderr || `Orca bridge ${command} returned invalid JSON (exit ${exec.exitCode}).`,
    );
  });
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
  return { routes, call, callRaw, submit: (payload: unknown) => call("submit-snapshot", payload) };
});

const decodeBindingResponse = Schema.decodeUnknownEffect(OrcaBotBindingResponse);
const decodeDigestResponseOption = Schema.decodeUnknownOption(OrcaBotDigestResponse);

function normalizeDigestPayload(exec: {
  readonly exitCode: number;
  readonly stderr: string;
  readonly data: Record<string, unknown> | null;
}) {
  if (exec.data !== null && !(exec.exitCode !== 0 && exec.data.ok === true)) {
    const decoded = decodeDigestResponseOption(exec.data);
    if (Option.isSome(decoded)) {
      return Effect.succeed(decoded.value);
    }
  }
  const rawAction = exec.data?.action;
  const action: OrcaBotDigestResponse["action"] =
    rawAction === "reconciling" ? "reconciling" : "blocked";
  return Effect.succeed({
    ok: false,
    action,
    reusedExisting: false,
    itemUid: typeof exec.data?.itemUid === "string" ? exec.data.itemUid : null,
    itemNumber:
      typeof exec.data?.itemNumber === "number" && Number.isSafeInteger(exec.data.itemNumber)
        ? exec.data.itemNumber
        : null,
    botName: typeof exec.data?.botName === "string" ? exec.data.botName : "",
    laneSlug: typeof exec.data?.laneSlug === "string" ? exec.data.laneSlug : null,
    digestFile: typeof exec.data?.digestFile === "string" ? exec.data.digestFile : null,
    failureCode:
      typeof exec.data?.failureCode === "string"
        ? exec.data.failureCode
        : exec.exitCode !== 0 && exec.data?.ok === true
          ? "bridge_exit_nonzero"
          : "invalid_request",
    error: formatOrcaBridgeError("submit-digest", exec),
  } satisfies OrcaBotDigestResponse);
}

/**
 * Shared locked digest executor for HTTP, Settle Reactor, and MCP `t3_orcabot_sync`.
 */
export const makeDigestExecutor = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const store = yield* makeStore(config.stateDir);
  const bridge = yield* makeBridge;
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectService;

  const digestOne = Effect.fn("OrcaHandoff.digest")(function* (input: OrcaBotDigestRequest) {
    return yield* store.exclusive(
      input.threadId,
      Effect.gen(function* () {
        const prior = yield* store.latest(input.threadId);
        const handoffActive = prior !== null && (prior.itemNumber !== null || hasPending(prior));
        const kind = input.kind ?? "milestone";
        if (handoffActive) {
          if (kind === "settle" || kind === "patrol") {
            return {
              ok: true,
              action: "skipped_handed_off",
              reusedExisting: false,
              itemUid: null,
              itemNumber: null,
              botName: "",
              laneSlug: null,
              digestFile: null,
            } satisfies OrcaBotDigestResponse;
          }
          return {
            ok: false,
            action: "blocked",
            reusedExisting: false,
            itemUid: null,
            itemNumber: null,
            botName: "",
            laneSlug: null,
            digestFile: null,
            failureCode: "already_handed_off",
            error: "Thread is already handed off to OrcaBot.",
          } satisfies OrcaBotDigestResponse;
        }
        const records = yield* projections.getThreadRecords(
          input.threadId,
          ["messages", "runs", "turnItems", "plans"],
          { messageRoles: ["user", "assistant"] },
        );
        const { thread } = records;
        const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
        const workspaceRoot = resolveWorkspace(thread.worktreePath, project?.workspaceRoot);
        const shell = yield* projections.getThreadShell(input.threadId);
        const messages = contextFacts(records).messages;
        const latestRunId =
          shell?.activeRunId ?? records.runs.at(-1)?.id ?? messages.at(-1)?.runId ?? null;
        const exec = yield* bridge.callRaw("submit-digest", {
          thread: {
            threadId: thread.id,
            projectId: thread.projectId,
            title: thread.title,
            worktreePath: thread.worktreePath,
            itemCount: shell?.itemCount ?? messages.length,
            latestRunId,
            updatedAt: DateTime.formatIso(thread.updatedAt),
          },
          serverHandoffActive: false,
          workspacePath: workspaceRoot ?? "",
          git: {
            worktreePath: workspaceRoot ?? "",
            branch: thread.branch ?? null,
          },
          messages,
          execute: true,
          digestOptions: {
            kind,
            ...(input.title ? { title: input.title } : {}),
            ...(input.summary ? { summary: input.summary } : {}),
            ...(input.artifacts ? { artifacts: input.artifacts } : {}),
            ...(input.linearIssues ? { linearIssues: input.linearIssues } : {}),
            ...(input.bot ? { bot: input.bot } : {}),
            ...(input.lane ? { lane: input.lane } : {}),
          },
        });
        return yield* normalizeDigestPayload(exec);
      }),
    );
  });

  return { digest: digestOne };
});

export const digestServiceLayer = Layer.effect(
  OrcaHandoffDigestService,
  makeDigestExecutor.pipe(
    Effect.map(({ digest }) => ({
      digest: (input) =>
        digest(input).pipe(
          Effect.mapError((err) => (err instanceof Error ? err.message : String(err))),
        ),
    })),
  ),
);

export const makeService = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const store = yield* makeStore(config.stateDir);
  const read = yield* makeSnapshotReader;
  const bridge = yield* makeBridge;
  const digestExecutor = yield* makeDigestExecutor;
  const orchestrator = yield* OrchestratorV2;
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectService;
  const observation = makeObservation(store, bridge.call);
  const returnOne = makeReturn(store, observation, yield* makeIsolation);
  const deliver = makeDelivery(store, bridge.submit);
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
            revision: row.operationRevision ?? row.revision,
            pendingNote: hasPending(row) ? (row.pendingOperation?.note ?? null) : null,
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
    const recovering = !!prior && hasPending(prior);
    if (recovering && !matchesPending(prior, input))
      return yield* handoffError(
        "Pending parameters differ. Retry the original handoff or abandon it.",
      );
    if (!recovering && input.retryOriginal)
      return yield* handoffError("No original request to retry.");
    if (input.revision !== (prior?.operationRevision ?? 0))
      return yield* handoffError("Handoff changed. Refresh before retrying.");
    const facts = yield* read(threadId, !recovering);
    if (prior && prior.sourceRef.projectId !== facts.sourceRef.projectId)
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
    const next = { ...facts, targetRef: target, note: input.note?.trim() ?? "" };
    if (prior?.lastConfirmed && alreadyConfirmed(prior, next)) {
      const base = prior.lastConfirmed;
      yield* store.originalSnapshot({
        ...prior,
        snapshotId: base.snapshotId,
        snapshotDigest: base.snapshotDigest,
      });
      const phase = prior.ackVerified
        ? prior.itemStatus === "working"
          ? "ORCA_ACTIVE"
          : "ORCA_ACKNOWLEDGED"
        : "SUBMITTED";
      if (prior.phase === "BLOCKED" || prior.failureCode !== null || prior.lastAttemptError) {
        yield* store.save({
          ...prior,
          phase,
          failureCode: null,
          lastAttemptError: null,
          pendingOperation: null,
          snapshotId: base.snapshotId,
          snapshotDigest: base.snapshotDigest,
          operationId: base.operationId,
          requestKey: base.requestKey,
          operationDigest: base.materialDigest,
          targetRef: base.target,
          partialSnapshot: base.partialSnapshot,
        });
      }
      return {
        ok: true,
        phase,
        failureCode: null,
        detail: null,
        reusedExisting: true,
        action: "reuse",
        handoffId: prior.handoffId,
        itemNumber: base.itemNumber,
        botName: base.target.botName,
        laneSlug: base.target.laneSlug,
        laneName: base.target.laneName,
        handoffFile: "",
        preTakeoverPatch: null,
        writerState: facts.writerState.state,
        settled: false,
        settledDetail: null,
      } satisfies OrcaHandoffExecuteResponse;
    }
    const {
      record: initial,
      snapshot,
      retry,
    } = yield* store.prepare(threadId, prior, recovering ? null : next);
    const prepared = yield* Clock.currentTimeMillis;
    const { record, raw } = yield* deliver(initial, snapshot);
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
      return yield* store.exclusive(input.threadId, action(input));
    });
  }
  const threadContext = Effect.fn("OrcaHandoff.threadContext")(function* (
    threadId: OrcaHandoffExecuteRequest["threadId"],
  ) {
    const records = yield* projections.getThreadRecords(threadId, []);
    const { thread } = records;
    const project = Option.getOrUndefined(yield* projects.getById(thread.projectId));
    const workspaceRoot = resolveWorkspace(thread.worktreePath, project?.workspaceRoot);
    return { thread, workspaceRoot };
  });

  const bindingGet = Effect.fn("OrcaHandoff.bindingGet")(function* (
    input: OrcaBotBindingGetRequest,
  ) {
    const { thread, workspaceRoot } = yield* threadContext(input.threadId);
    const raw = yield* bridge.call("binding-get", {
      threadId: input.threadId,
      projectId: thread.projectId,
      workspaceRoot,
      ...(input.bot ? { bot: input.bot } : {}),
    });
    return yield* decodeBindingResponse(raw);
  });

  const bindingSet = Effect.fn("OrcaHandoff.bindingSet")(function* (
    input: OrcaBotBindingSetRequest,
  ) {
    const { thread, workspaceRoot } = yield* threadContext(input.threadId);
    const raw = yield* bridge.call("binding-set", {
      threadId: input.threadId,
      projectId: thread.projectId,
      workspaceRoot,
      ...(input.mode !== undefined ? { mode: input.mode } : {}),
      ...(input.bot !== undefined ? { bot: input.bot } : {}),
      ...(input.lane !== undefined ? { lane: input.lane } : {}),
      ...(input.setProjectDefault !== undefined
        ? { setProjectDefault: input.setProjectDefault }
        : {}),
      ...(input.clearProjectDefault !== undefined
        ? { clearProjectDefault: input.clearProjectDefault }
        : {}),
    });
    return yield* decodeBindingResponse(raw);
  });

  const refresh = exclusive(
    (input: {
      threadId: OrcaHandoffExecuteRequest["threadId"];
      files: boolean;
      operate: boolean;
    }) => observation.status({ ...input, refresh: true }, input.files, input.operate),
  );
  return {
    options,
    execute: exclusive(executeOne),
    returnToT3: exclusive(returnOne),
    abandon: exclusive(
      Effect.fn("OrcaHandoff.abandonOperation")(function* (input: {
        threadId: OrcaHandoffExecuteRequest["threadId"];
        revision: number;
      }) {
        return statusView(yield* store.abandon(input.threadId, input.revision), true);
      }),
    ),
    bindingGet,
    bindingSet,
    digest: digestExecutor.digest,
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
        "abandon",
        Effect.fn("environment.orcaHandoff.abandon")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          yield* requireEnvironmentScope(AuthFilesystemReadScope);
          return yield* service
            .abandon(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      )
      .handle(
        "status",
        Effect.fn("environment.orcaHandoff.status")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          const session = yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          const files = session.scopes.has(AuthFilesystemReadScope);
          const operate = session.scopes.has(AuthOrchestrationOperateScope);
          return yield* (
            args.payload.refresh
              ? service.refresh({ threadId: args.payload.threadId, files, operate })
              : service.status(args.payload, files, operate)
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
      )
      .handle(
        "bindingGet",
        Effect.fn("environment.orcaHandoff.bindingGet")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* service
            .bindingGet(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      )
      .handle(
        "bindingSet",
        Effect.fn("environment.orcaHandoff.bindingSet")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* service
            .bindingSet(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      )
      .handle(
        "digest",
        Effect.fn("environment.orcaHandoff.digest")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationOperateScope);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* service
            .digest(args.payload)
            .pipe(traceLocalHandlerWork, Effect.mapError(internal));
        }),
      );
  }),
);
