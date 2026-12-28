import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Atom from "effect/reactivity/Atom";

import { createThreadDialog } from "../components/chat/threadOverlayRetention";
import { connectionAtomRuntime } from "../connection/runtime";

export const orcaBotHandoffDialog = createThreadDialog("orca-handoff:dialog-thread");
export const openOrcaBotHandoffDialog = orcaBotHandoffDialog.open;

export function makeOrcaHandoffOptionsKey(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly bot?: string;
}): string {
  return `${input.environmentId}\0${input.threadId}\0${input.bot ?? ""}`;
}

export const orcaHandoffOptionsAtom = Atom.family((key: string) =>
  connectionAtomRuntime
    .atom(
      Effect.fn("orcaHandoff.options")(function* () {
        const [environmentId = "", threadId = "", bot = ""] = key.split("\0");
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        return yield* registry.run(
          environmentId as EnvironmentId,
          executeConnectedEnvironmentHttpRequest({
            group: "orcaHandoff",
            method: "POST",
            url: (urls) => urls.options(),
            timeoutMs: 60_000,
            request: ({ client, headers }) =>
              client.options({
                headers,
                payload: {
                  threadId: threadId as ThreadId,
                  ...(bot ? { bot } : {}),
                },
              }),
          }),
        );
      }),
    )
    .pipe(Atom.withLabel(`orca-handoff:options:${key}`)),
);

export const orcaHandoffExecuteCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "orcaHandoff.execute",
  execute: Effect.fn("orcaHandoff.execute")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly bot?: string;
    readonly lane?: string;
    readonly note?: string;
    readonly settle?: boolean;
    readonly revision: number;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      input.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "orcaHandoff",
        method: "POST",
        url: (urls) => urls.execute(),
        timeoutMs: 125_000,
        request: ({ client, headers }) =>
          client.execute({
            headers,
            payload: {
              threadId: input.threadId,
              revision: input.revision,
              ...(input.bot ? { bot: input.bot } : {}),
              ...(input.lane ? { lane: input.lane } : {}),
              ...(input.note ? { note: input.note } : {}),
              ...(input.settle === undefined ? {} : { settle: input.settle }),
            },
          }),
      }),
    );
  }),
});
