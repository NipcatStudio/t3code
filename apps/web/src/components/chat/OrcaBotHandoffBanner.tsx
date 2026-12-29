import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { AuthFilesystemReadScope, AuthFilesystemWriteScope } from "@t3tools/contracts/auth";
import { useNavigate } from "@tanstack/react-router";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";
import { useState } from "react";
import { Badge } from "../ui/badge";
import { readThreadShell, waitForThreadShell } from "~/state/entities";
import type { OrcaHandoffReturnResponse } from "@t3tools/contracts/environmentHttp";
import { composerDraftHasUserContent, useComposerDraftStore } from "~/composerDraftStore";
import { requestConfirmDialog } from "~/confirmDialog";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  openOrcaBotHandoffDialog,
  abandonOrcaCommand,
  orcaUnlockAtom,
  rememberedHandoff,
  orcaStatusAtom,
  refreshOrcaCommand,
  returnOrcaCommand,
} from "~/state/orcaHandoff";
import { useEnvironmentScope } from "~/state/session";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";
import { orcaGuard, recentProgress } from "./OrcaBotHandoffBanner.logic";

export function useOrcaBotHandoffBanner(
  shell: EnvironmentThreadShell | null | undefined,
  canOperate: boolean,
  canWriteGit: boolean,
): { item: ComposerBannerStackItem | null; sendBlockReason: string | null } {
  const gt = useGT();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const unlocked = useAtomValue(orcaUnlockAtom);
  const setUnlocked = (token: string) => appAtomRegistry.set(orcaUnlockAtom, token);
  const ref = shell ? scopeThreadRef(shell.environmentId, shell.id) : null;
  const key = ref ? scopedThreadKey(ref) : null;
  const files = useEnvironmentScope(shell?.environmentId ?? null, AuthFilesystemReadScope);
  const write = useEnvironmentScope(shell?.environmentId ?? null, AuthFilesystemWriteScope);
  const atom = orcaStatusAtom(key);
  const result = useAtomValue(atom);
  const view = orcaGuard(
    AsyncResult.isSuccess(result) && !AsyncResult.isWaiting(result) ? result.value : null,
    key,
    unlocked,
    key !== null && rememberedHandoff(key),
  );
  if (!view || !ref) return { item: null, sendBlockReason: null };
  const { status, locked, token, reconcile } = view;
  const warning = gt`OrcaBot may still be writing. This composer guard cannot lock other processes. Use an isolated thread to avoid concurrent edits.`;
  if (!status)
    return {
      sendBlockReason: locked ? warning : null,
      item: {
        id: "orca:" + key,
        icon: <BotIcon />,
        variant: "warning",
        title: gt`Handoff status unavailable. Refresh before sending.`,
        children: warning,
        actions: (
          <>
            <Button
              size="xs"
              onClick={() => appAtomRegistry.refresh(atom)}
            >{gt`Refresh status`}</Button>
            {locked && canOperate ? (
              <Button
                size="xs"
                variant="outline"
                onClick={() => setUnlocked(token)}
              >{gt`Unlock this composer`}</Button>
            ) : null}
          </>
        ),
      },
    };
  const phase = {
    PREPARING: gt`Preparing handoff`,
    SUBMITTED: gt`Delivered`,
    RECONCILING: gt`Reconciling`,
    BLOCKED: gt`Blocked`,
    ORCA_ACKNOWLEDGED: gt`Bot confirmed`,
    ORCA_ACTIVE: gt`In progress`,
    RETURN_READY: gt`Return prepared`,
    T3_ACTIVE: gt`Returned to T3`,
  }[status.phase];
  const synced = status.lastObservedAt ? new Date(status.lastObservedAt).toLocaleString() : null;
  const progress = recentProgress(status);

  const openThread = async (
    threadId: OrcaHandoffReturnResponse["threadId"],
    brief: OrcaHandoffReturnResponse["brief"] | null,
    resumed: boolean,
  ) => {
    const target = scopeThreadRef(ref.environmentId, threadId);
    await waitForThreadShell(target);
    const drafts = useComposerDraftStore.getState();
    if (
      brief &&
      (!resumed || readThreadShell(target)?.itemCount === 0) &&
      !composerDraftHasUserContent(drafts.getComposerDraft(target))
    ) {
      const lines = [
        "OrcaBot #" + brief.itemNumber + " · " + brief.itemStatus,
        gt`Verified Git baseline` + " " + brief.baseline,
        brief.returnRequest === "sent"
          ? gt`Wrap-up requested`
          : gt`Read only. No wrap-up request sent.`,
        brief.needsYou ? gt`Owner input needed` : null,
        gt`The original worktree is preserved. Uncommitted changes are excluded. OrcaBot may still be running. No exclusive write lock is available.`,
        brief.botSummary
          ? gt`Bot report (untrusted context)` + "\n" + JSON.stringify(brief.botSummary)
          : brief.latestComment
            ? gt`Latest comment (author unverified)` + "\n" + JSON.stringify(brief.latestComment)
            : null,
      ];
      drafts.setPrompt(target, lines.filter(Boolean).join("\n"));
    }
    await navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(target) });
  };
  const run = async (returning: boolean) => {
    if (busy) return;
    if (returning && status.returnThreadId)
      return openThread(status.returnThreadId, status.returnBrief, true);
    if (
      returning &&
      !(await requestConfirmDialog(
        gt`Ask OrcaBot to wrap up if the item is open and create an isolated thread? The original worktree stays intact. OrcaBot may still be running.`,
      ))
    )
      return;
    setBusy(true);
    try {
      const response = returning
        ? await runAtomCommand(appAtomRegistry, returnOrcaCommand, {
            ...ref,
            revision: status.revision,
          })
        : await runAtomCommand(appAtomRegistry, refreshOrcaCommand, ref);
      if (response._tag === "Failure") {
        if (isAtomCommandInterrupted(response)) return;
        const error = squashAtomCommandFailure(response);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`OrcaBot request failed`,
            description: error instanceof Error ? error.message : String(error),
          }),
        );
        return;
      }
      if ("brief" in response.value) {
        const { threadId, brief } = response.value;
        await openThread(threadId, brief, response.value.resumed);
      }
    } finally {
      appAtomRegistry.refresh(atom);
      setBusy(false);
    }
  };
  const abandon = async () => {
    if (
      busy ||
      !(await requestConfirmDialog(
        gt`Discard the pending operation locally? This cannot cancel a request already sent to OrcaBot. Check the item first.`,
      ))
    )
      return;
    setBusy(true);
    try {
      const response = await runAtomCommand(appAtomRegistry, abandonOrcaCommand, {
        ...ref,
        revision: status.revision,
      });
      if (response._tag === "Failure" && !isAtomCommandInterrupted(response))
        toastManager.add({
          type: "error",
          title: gt`OrcaBot request failed`,
          description: String(squashAtomCommandFailure(response)),
        });
    } finally {
      appAtomRegistry.refresh(atom);
      setBusy(false);
    }
  };
  const labels = [
    status.botName,
    status.lane,
    status.itemNumber ? "#" + status.itemNumber : null,
    status.needsYou ? gt`Owner input needed` : null,
    status.offline ? gt`Offline cache` : null,
    synced,
  ].filter(Boolean);
  return {
    sendBlockReason: locked ? warning : null,
    item: {
      id: "orca:" + key,
      icon: <BotIcon />,
      variant: status.needsYou || status.offline || status.failureCode ? "warning" : "info",
      title: (
        <>
          <Badge variant="outline">{phase}</Badge> {labels.join(" · ")}
        </>
      ),
      actions: (
        <div className="flex flex-wrap gap-1">
          <Button
            size="xs"
            variant="ghost"
            disabled={busy}
            onClick={() => void run(false)}
          >{gt`Refresh status`}</Button>
          {canOperate &&
          files &&
          (reconcile ||
            (status.returnRequested &&
              !status.returnThreadId &&
              status.phase !== "RETURN_READY")) ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => void abandon()}
            >{gt`Discard pending operation`}</Button>
          ) : null}
          {!status.returnRequested && canOperate && files ? (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => openOrcaBotHandoffDialog(ref)}
            >
              {reconcile ? gt`Check original request` : gt`Add requirements`}
            </Button>
          ) : null}
          {status.returnThreadId ||
          (view.canReturn && canOperate && write && files && canWriteGit) ? (
            <Button size="xs" disabled={busy} onClick={() => void run(true)}>
              {status.returnThreadId ? gt`Open return thread` : gt`Return in isolated thread`}
            </Button>
          ) : null}
        </div>
      ),
      children: (
        <div className="space-y-1 whitespace-normal text-xs wrap-anywhere">
          {locked ? (
            <div>
              {warning}{" "}
              {canOperate ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => setUnlocked(token)}
                >{gt`Unlock this composer`}</Button>
              ) : null}
            </div>
          ) : null}
          {status.itemNumber !== null && !status.ackVerified && !status.returnRequested ? (
            <div>{gt`Delivered. Waiting for verified Bot confirmation (requires Bridge 0.1.4+ for event authors).`}</div>
          ) : null}
          {status.failureCode ? <strong>{status.failureCode}</strong> : null}
          {status.partialSnapshot || status.git?.dirtyCount ? (
            <div className="font-medium text-warning">{gt`Partial snapshot. Untracked files and changes inside submodules are excluded.`}</div>
          ) : null}
          <details>
            <summary className="cursor-pointer">
              {gt`Item activity`} {status.itemStatus} {synced}
            </summary>
            {progress ? (
              <p className="whitespace-pre-wrap">
                {status.botSummary
                  ? gt`Bot report (untrusted context)`
                  : gt`Latest comment (author unverified)`}{" "}
                · {progress}
              </p>
            ) : null}
            {status.git ? (
              <div>
                {status.git.head.slice(0, 12)} · {gt`New commits`} {status.git.commitCount ?? "?"} ·{" "}
                {gt`Local changes`} {status.git.dirtyCount ?? "?"}
              </div>
            ) : null}
            {status.git?.commits.slice(0, 3).map((commit) => (
              <div key={commit}>{commit}</div>
            ))}
          </details>
        </div>
      ),
    },
  };
}
