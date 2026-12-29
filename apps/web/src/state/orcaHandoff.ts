import { parseScopedThreadKey, scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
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

export const orcaBotBindingDialog = createThreadDialog("orca-binding:dialog-thread");
export const openOrcaBotBindingDialog = orcaBotBindingDialog.open;

export function makeOrcaBotBindingKey(input: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly bot?: string;
}): string {
  return `${input.environmentId}\0${input.threadId}\0${input.bot ?? ""}`;
}

export const orcaBotBindingAtom = Atom.family((key: string) =>
  connectionAtomRuntime
    .atom(
      Effect.fn("orcaHandoff.bindingGet")(function* () {
        const [environmentId = "", threadId = "", bot = ""] = key.split("\0");
        const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
        return yield* registry.run(
          environmentId as EnvironmentId,
          executeConnectedEnvironmentHttpRequest({
            group: "orcaHandoff",
            method: "POST",
            url: (urls) => urls.bindingGet(),
            timeoutMs: 30_000,
            request: ({ client, headers }) =>
              client.bindingGet({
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
    .pipe(Atom.withLabel(`orca-binding:get:${key}`)),
);

export const orcaBotBindingSetCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "orcaHandoff.bindingSet",
  execute: Effect.fn("orcaHandoff.bindingSet")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly mode?: "bound" | "disabled" | "inherit";
    readonly bot?: string;
    readonly lane?: string | null;
    readonly setProjectDefault?: boolean;
    readonly clearProjectDefault?: boolean;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      input.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "orcaHandoff",
        method: "POST",
        url: (urls) => urls.bindingSet(),
        timeoutMs: 45_000,
        request: ({ client, headers }) =>
          client.bindingSet({
            headers,
            payload: {
              threadId: input.threadId,
              ...(input.mode !== undefined ? { mode: input.mode } : {}),
              ...(input.bot !== undefined ? { bot: input.bot } : {}),
              ...(input.lane !== undefined ? { lane: input.lane } : {}),
              ...(input.setProjectDefault !== undefined
                ? { setProjectDefault: input.setProjectDefault }
                : {}),
              ...(input.clearProjectDefault !== undefined
                ? { clearProjectDefault: input.clearProjectDefault }
                : {}),
            },
          }),
      }),
    );
  }),
});

export const orcaBotDigestCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "orcaHandoff.digest",
  execute: Effect.fn("orcaHandoff.digest")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly kind?: "milestone" | "settle" | "patrol" | "manual";
    readonly summary?: string;
    readonly bot?: string;
    readonly lane?: string;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      input.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "orcaHandoff",
        method: "POST",
        url: (urls) => urls.digest(),
        timeoutMs: 95_000,
        request: ({ client, headers }) =>
          client.digest({
            headers,
            payload: {
              threadId: input.threadId,
              ...(input.kind ? { kind: input.kind } : {}),
              ...(input.summary ? { summary: input.summary } : {}),
              ...(input.bot ? { bot: input.bot } : {}),
              ...(input.lane ? { lane: input.lane } : {}),
            },
          }),
      }),
    );
  }),
});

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
    readonly retryOriginal?: boolean;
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
        timeoutMs: 210_000,
        request: ({ client, headers }) =>
          client.execute({
            headers,
            payload: {
              threadId: input.threadId,
              revision: input.revision,
              ...(input.retryOriginal ? { retryOriginal: true } : {}),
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

export const orcaUnlockAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("orca-handoff:unlock"),
);
const known = new Set<string>();
const prefix = "t3.orcaHandoff.known:";
export function rememberedHandoff(key: string) {
  if (known.has(key)) return true;
  try {
    return window.localStorage.getItem(prefix + key) === "1";
  } catch {
    return false;
  }
}
export function rememberHandoff(key: string, active = true) {
  if (active) known.add(key);
  else known.delete(key);
  try {
    if (active) window.localStorage.setItem(prefix + key, "1");
    else window.localStorage.removeItem(prefix + key);
  } catch {
    // Storage can be disabled. The in-memory guard remains active.
  }
}
const fetchStatus = Effect.fn("orcaHandoff.status")(function* (
  ref: ScopedThreadRef,
  refresh: boolean,
) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const status = yield* registry.run(
    ref.environmentId,
    executeConnectedEnvironmentHttpRequest({
      group: "orcaHandoff",
      method: "POST",
      url: (urls) => urls.status(),
      timeoutMs: 95_000,
      request: ({ client, headers }) =>
        client.status({ headers, payload: { threadId: ref.threadId, refresh } }),
    }),
  );
  rememberHandoff(
    scopedThreadKey(ref),
    status.handedOff &&
      (status.itemNumber !== null ||
        status.failureCode === "confirmed_baseline_unavailable" ||
        status.phase === "PREPARING" ||
        status.phase === "RECONCILING"),
  );
  return status;
});

export const orcaStatusAtom = Atom.family((key: string | null) =>
  connectionAtomRuntime
    .atom(
      Effect.gen(function* () {
        const ref = key === null ? null : parseScopedThreadKey(key);
        return ref ? yield* fetchStatus(ref, false) : null;
      }),
    )
    .pipe(Atom.withLabel("orca-handoff:status")),
);

export const refreshOrcaCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "orcaHandoff.refresh",
  execute: (ref: ScopedThreadRef) => fetchStatus(ref, true),
});
export const returnOrcaCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "orcaHandoff.return",
  execute: Effect.fn("orcaHandoff.return")(function* (
    input: ScopedThreadRef & { revision: number },
  ) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      input.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "orcaHandoff",
        method: "POST",
        url: (urls) => urls.returnToT3(),
        timeoutMs: 300_000,
        request: ({ client, headers }) =>
          client.returnToT3({
            headers,
            payload: { threadId: input.threadId, revision: input.revision },
          }),
      }),
    );
  }),
});
export const abandonOrcaCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "orcaHandoff.abandon",
  execute: Effect.fn("orcaHandoff.abandon")(function* (
    input: ScopedThreadRef & { revision: number },
  ) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      input.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "orcaHandoff",
        method: "POST",
        url: (urls) => urls.abandon(),
        timeoutMs: 300_000,
        request: ({ client, headers }) =>
          client.abandon({
            headers,
            payload: { threadId: input.threadId, revision: input.revision },
          }),
      }),
    );
  }),
});
