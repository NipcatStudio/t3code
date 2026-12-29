import { isDelegatedAppThread } from "@t3tools/contracts/orchestrationV2";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { ServerConfig } from "../config.ts";
import * as OrchestrationEventStore from "../persistence/OrchestrationEventStore.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectService } from "../project/ProjectService.ts";
import { forkParked } from "../serverActivation.ts";
import { resolveLocalOrcaBotBinding } from "./OrcaBotBinding.ts";
import { resolveWorkspace } from "./OrcaHandoffSnapshot.ts";
import { makeStore } from "./OrcaHandoffStore.ts";
import { makeBridge } from "./http.ts";

export interface OrcaBotSyncReactorShape {
  readonly start: () => Effect.Effect<void, never, Scope.Scope>;
}

export class OrcaBotSyncReactor extends Context.Service<
  OrcaBotSyncReactor,
  OrcaBotSyncReactorShape
>()("t3/orcaHandoff/OrcaBotSyncReactor") {}

/**
 * Pure decision helper for whether a settled thread should trigger a best-effort `t3-digest`.
 */
export function shouldAutoDigestOnSettle(input: {
  readonly effectiveMode: "bound" | "disabled" | "unbound";
  readonly delegated: boolean;
  readonly handedOff: boolean;
  readonly hasAssistantReply: boolean;
}): boolean {
  return (
    input.effectiveMode === "bound" &&
    !input.delegated &&
    !input.handedOff &&
    input.hasAssistantReply
  );
}

const make = Effect.gen(function* () {
  const config = yield* ServerConfig;
  const events = yield* OrchestrationEventStore.OrchestrationEventStore;
  const projections = yield* ProjectionStoreV2;
  const projects = yield* ProjectService;
  const store = yield* makeStore(config.stateDir);
  const bridge = yield* makeBridge;

  const handleSettled = Effect.fn("OrcaBotSyncReactor.handleSettled")(function* (
    threadId: ThreadId,
  ) {
    const records = yield* projections
      .getThreadRecords(threadId, ["messages"], { messageRoles: ["user", "assistant"] })
      .pipe(Effect.orElseSucceed(() => null));
    if (!records) return;
    const { thread, messages } = records;
    if (thread.deletedAt !== null || thread.archivedAt !== null) return;
    const delegated = isDelegatedAppThread(thread);
    const hasAssistantReply = messages.some(
      (m) => m.role === "assistant" && m.text.trim().length > 0,
    );
    const project = Option.getOrUndefined(
      yield* projects.getById(thread.projectId).pipe(Effect.orElseSucceed(() => Option.none())),
    );
    const workspaceRoot = resolveWorkspace(thread.worktreePath, project?.workspaceRoot);
    const binding = yield* resolveLocalOrcaBotBinding({
      threadId: thread.id,
      projectId: thread.projectId,
      workspaceRoot: workspaceRoot ?? null,
    });
    const handoff = yield* store.latest(thread.id).pipe(Effect.orElseSucceed(() => null));
    if (
      !shouldAutoDigestOnSettle({
        effectiveMode: binding.effectiveMode,
        delegated,
        handedOff: handoff !== null && handoff.itemNumber !== null,
        hasAssistantReply,
      })
    ) {
      return;
    }
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    yield* bridge
      .call("submit-digest", {
        thread: {
          threadId: thread.id,
          projectId: thread.projectId,
          title: thread.title,
          worktreePath: thread.worktreePath,
          itemCount: shell?.itemCount ?? messages.length,
          updatedAt: DateTime.formatIso(thread.updatedAt),
        },
        workspacePath: workspaceRoot ?? "",
        git: {
          worktreePath: workspaceRoot ?? "",
          branch: thread.branch ?? null,
        },
        messages: messages.slice(-12).map((m) => ({
          id: m.id,
          role: m.role,
          text: m.text,
          runId: m.runId,
        })),
        execute: true,
        digestOptions: { kind: "settle" },
      })
      .pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("OrcaBot settle digest failed", { threadId, cause }),
        ),
      );
  });

  const start: OrcaBotSyncReactorShape["start"] = () =>
    events.latestApplicationSequence.pipe(
      Effect.flatMap((afterSequence) =>
        forkParked(
          events
            .streamProjectedApplicationEvents({
              afterSequence,
              filter: (stored) => "event" in stored && stored.event.type === "thread.settled",
              project: (stored) => ({
                sequence: stored.sequence,
                threadId: "event" in stored ? stored.event.threadId : null,
              }),
            })
            .pipe(
              Stream.runForEach((item) =>
                item.threadId === null ? Effect.void : handleSettled(item.threadId),
              ),
              Effect.catchCause((cause) =>
                Cause.hasInterruptsOnly(cause)
                  ? Effect.interrupt
                  : Effect.logWarning("OrcaBotSyncReactor stream stopped", { cause }),
              ),
            ),
        ),
      ),
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logWarning("OrcaBotSyncReactor failed to start", { cause }),
      ),
    );

  return { start } satisfies OrcaBotSyncReactorShape;
});

export const layer = Layer.effect(OrcaBotSyncReactor, make);
