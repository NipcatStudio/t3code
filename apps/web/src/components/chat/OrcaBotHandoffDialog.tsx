import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrcaHandoffOptionsResponse } from "@t3tools/contracts/environmentHttp";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { T, useGT, Var } from "gt-react";
import { AlertTriangleIcon, BotIcon, GitBranchIcon } from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadShellSelector } from "~/state/entities";
import {
  makeOrcaHandoffOptionsKey,
  orcaBotHandoffDialog,
  orcaHandoffExecuteCommand,
  orcaHandoffOptionsAtom,
  orcaStatusAtom,
  rememberHandoff,
  orcaUnlockAtom,
} from "~/state/orcaHandoff";
import { threadEnvironment } from "~/state/threads";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import { DialogWindow } from "../DialogWindow";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Spinner } from "../ui/spinner";
import { stackedThreadToast, toastManager } from "../ui/toast";

export function OrcaBotHandoffDialogHost() {
  const request = useAtomValue(orcaBotHandoffDialog.atom);
  if (request === null) return null;
  const close = () => orcaBotHandoffDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <OrcaBotHandoffDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function buildHandedOffTitle(
  currentTitle: string,
  botName: string,
  itemNumber: number | null,
): string {
  const cleanTitle = currentTitle.replace(/^\[已(?:移交|投递)→[^\]]+\]\s*/, "").trim();
  const prefix = itemNumber !== null ? `[已投递→${botName} #${itemNumber}]` : `[已投递→${botName}]`;
  return cleanTitle ? `${prefix} ${cleanTitle}` : prefix;
}

function OrcaBotHandoffDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const currentTitle = useQuietThreadShellSelector(threadRef, (shell) => shell?.title ?? "");
  const updateThreadMetadata = useOrchestrationCommand(threadEnvironment.updateMetadata, {
    reportFailure: false,
  });

  const [pickedBot, setPickedBot] = useState<string | undefined>(undefined);
  const [pickedLane, setPickedLane] = useState<string | undefined>(undefined);
  const [note, setNote] = useState("");
  const [renameAfter, setRenameAfter] = useState(true);
  const [settleAfter, setSettleAfter] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const queryKey = makeOrcaHandoffOptionsKey({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    ...(pickedBot ? { bot: pickedBot } : {}),
  });
  const refresh = useAtomRefresh(orcaHandoffOptionsAtom(queryKey));
  const optionsResult = useAtomValue(orcaHandoffOptionsAtom(queryKey));

  const loading = AsyncResult.isInitial(optionsResult) || AsyncResult.isWaiting(optionsResult);
  const data: OrcaHandoffOptionsResponse | null = AsyncResult.isSuccess(optionsResult)
    ? optionsResult.value
    : null;
  const loadError: string | null = AsyncResult.isFailure(optionsResult)
    ? (() => {
        const err = squashAtomCommandFailure({ cause: optionsResult.cause });
        return err instanceof Error ? err.message : String(err);
      })()
    : null;

  const recovering = data?.current?.phase === "RECONCILING" || data?.current?.phase === "PREPARING";
  const activeBotName = data?.selectedBotName ?? undefined;
  const activeBotId = pickedBot ?? data?.selectedBotId ?? undefined;
  const activeLaneSlug =
    pickedLane && data?.lanes.some((l) => l.slug === pickedLane)
      ? pickedLane
      : (data?.selectedLaneSlug ?? data?.lanes[0]?.slug ?? "");

  const handleSubmit = () => {
    if (!data?.available || submitting) return;
    if (recovering && note.trim() && note.trim() !== data.current?.pendingNote) {
      toastManager.add({
        type: "warning",
        title: gt`Your note differs from the pending request. Close and reopen to retry the original.`,
      });
      return;
    }
    setSubmitting(true);
    const trimmedNote = note.trim() || undefined;
    void runAtomCommand(appAtomRegistry, orcaHandoffExecuteCommand, {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      ...(recovering
        ? {
            retryOriginal: true,
            ...(pickedBot ? { bot: pickedBot } : {}),
            ...(pickedLane ? { lane: pickedLane } : {}),
          }
        : {
            ...(activeBotId ? { bot: activeBotId } : {}),
            ...(activeLaneSlug ? { lane: activeLaneSlug } : {}),
            ...(trimmedNote ? { note: trimmedNote } : {}),
          }),
      settle: settleAfter && !recovering,
      revision: data.current?.revision ?? 0,
    }).then(async (result) => {
      if (result._tag === "Failure" || result.value.ok || result.value.phase === "RECONCILING") {
        rememberHandoff(scopedThreadKey(threadRef));
        appAtomRegistry.set(orcaUnlockAtom, null);
      }
      refresh();
      appAtomRegistry.refresh(orcaStatusAtom(scopedThreadKey(threadRef)));
      if (result._tag === "Failure") {
        setSubmitting(false);
        if (isAtomCommandInterrupted(result)) return;
        const err = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: gt`Could not hand off to OrcaBot`,
            description: err instanceof Error ? err.message : String(err),
          }),
        );
        return;
      }
      const res = result.value;
      if (!res.ok) {
        setSubmitting(false);
        toastManager.add(
          stackedThreadToast({
            type: "warning",
            title:
              res.phase === "RECONCILING"
                ? gt`Delivery unconfirmed. Check the original request before retrying.`
                : gt`Could not hand off to OrcaBot`,
            description: [res.failureCode, res.detail].filter(Boolean).join(" · "),
          }),
        );
        return;
      }
      if (renameAfter) {
        const nextTitle = buildHandedOffTitle(
          currentTitle || data.threadTitle || "",
          res.botName,
          res.itemNumber,
        );
        const rename = await updateThreadMetadata({
          environmentId: threadRef.environmentId,
          input: { threadId: threadRef.threadId, title: nextTitle },
        }).catch(() => null);
        if (!rename || rename._tag === "Failure") {
          toastManager.add(
            stackedThreadToast({
              type: "warning",
              title: gt`Delivered, but the thread title could not be updated.`,
            }),
          );
        }
      }
      const itemLabel = res.itemNumber !== null ? `#${res.itemNumber}` : res.handoffId;
      toastManager.add(
        stackedThreadToast({
          type: "success",
          title: res.reusedExisting
            ? gt`Using existing item ${{ item: itemLabel }}. No new notification was sent.`
            : gt`Delivered to ${{ bot: res.botName }} (${{ item: itemLabel }}). Waiting for bot confirmation.`,
          description: res.settledDetail ?? undefined,
        }),
      );
      onClose();
    });
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="inline-flex items-center gap-2">
              <BotIcon className="size-4 shrink-0" />
              <T>Hand off to OrcaBot</T>
            </span>
          </DialogTitle>
          <DialogDescription>
            <T>
              Send the current task and workspace snapshot to a Bot Item. The bot must confirm
              before taking over.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {data?.current ? (
              <div className="space-y-1 text-sm" role="status">
                <p>
                  {[
                    data.current.botName,
                    data.current.laneSlug,
                    data.current.itemNumber !== null ? "#" + data.current.itemNumber : null,
                    data.current.phase,
                    data.current.failureCode,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                {recovering ? (
                  <p>
                    <T>Delivery unconfirmed. Check the original request before retrying.</T>
                  </p>
                ) : null}
              </div>
            ) : null}
            {loading && data === null ? (
              <p className="flex items-center gap-2 text-muted-foreground text-sm">
                <Spinner size="sm" />
                <T>Inspecting worktree and OrcaBot lanes…</T>
              </p>
            ) : loadError !== null ? (
              <p role="alert" className="text-destructive text-sm">
                {loadError}
              </p>
            ) : data === null || !data.available ? (
              <p role="alert" className="text-destructive text-sm">
                {data?.reason ?? gt`OrcaBot handoff is unavailable on this machine.`}
              </p>
            ) : (
              <>
                <div className="space-y-1.5 rounded-md border border-border bg-muted/30 p-3 text-xs">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Badge variant="outline">{data.worktreeKind ?? "unknown"}</Badge>
                    {data.branch ? (
                      <span className="inline-flex items-center gap-1 font-mono text-foreground">
                        <GitBranchIcon className="size-3" />
                        {data.branch}
                        {data.headShort ? `@${data.headShort}` : ""}
                      </span>
                    ) : null}
                    {data.dirtyCount > 0 ? (
                      <Badge variant="secondary">
                        <T>
                          <Var>{data.dirtyCount}</Var> uncommitted changes
                        </T>
                      </Badge>
                    ) : data.worktreeKind === "non-git" ? null : (
                      <Badge variant="secondary">
                        <T>Clean worktree</T>
                      </Badge>
                    )}
                  </div>
                  {data.partialSnapshot ? (
                    <p role="note">
                      <T>
                        Partial snapshot. A Git patch covers tracked changes only. Untracked files,
                        staging state and changes inside submodules are excluded.
                      </T>
                    </p>
                  ) : null}
                  {data.worktreePath ? (
                    <p className="truncate font-mono text-muted-foreground">{data.worktreePath}</p>
                  ) : null}
                  {!data.safeImmediateWrite ? (
                    <p className="flex items-start gap-1.5 pt-1 text-foreground">
                      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0 text-destructive" />
                      <T>
                        This thread is still active (<Var>{data.writerState ?? "busy"}</Var>). You
                        can still hand off now; OrcaBot will inspect read-only until writing stops.
                      </T>
                    </p>
                  ) : null}
                </div>

                {!recovering && !data.current?.itemNumber && data.bots.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="font-medium text-muted-foreground text-xs">
                      <T>Target Bot</T>
                    </div>
                    <RadioGroup
                      aria-label={gt`Target Bot`}
                      value={activeBotId ?? ""}
                      onValueChange={(val) => {
                        setPickedBot(String(val));
                        setPickedLane(undefined);
                      }}
                      className="flex flex-row flex-wrap"
                    >
                      {data.bots.map((bot) => (
                        <label
                          key={bot.botId}
                          className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-2.5 py-1.5 text-sm"
                        >
                          <Radio value={bot.botId} />
                          <span className="font-medium">{bot.name}</span>
                        </label>
                      ))}
                    </RadioGroup>
                  </div>
                ) : null}

                {!recovering && !data.current?.itemNumber && data.lanes.length > 0 ? (
                  <div className="space-y-1.5">
                    <div className="font-medium text-muted-foreground text-xs">
                      <T>Target Lane</T>
                    </div>
                    <div className="max-h-44 overflow-y-auto pr-1">
                      <RadioGroup
                        aria-label={gt`Target Lane`}
                        value={activeLaneSlug}
                        onValueChange={(val) => setPickedLane(String(val))}
                      >
                        {data.lanes.map((lane) => {
                          const isRecommended =
                            lane.slug === data.selectedLaneSlug &&
                            data.matchReason !== null &&
                            data.matchReason.startsWith("auto-matched");
                          return (
                            <label
                              key={lane.id}
                              className="flex cursor-pointer items-start gap-2.5 rounded-md border border-border/70 px-2.5 py-1.5 text-sm"
                            >
                              <Radio className="mt-0.5" value={lane.slug} />
                              <span className="flex min-w-0 flex-col gap-0.5">
                                <span className="flex items-center gap-1.5 font-medium">
                                  <span className="truncate">{lane.name}</span>
                                  <span className="font-mono text-muted-foreground text-xs">
                                    {lane.slug}
                                  </span>
                                  {isRecommended ? (
                                    <Badge variant="secondary">
                                      <T>Auto-matched</T>
                                    </Badge>
                                  ) : null}
                                </span>
                                {lane.purpose ? (
                                  <span className="line-clamp-1 text-muted-foreground text-xs">
                                    {lane.purpose}
                                  </span>
                                ) : null}
                              </span>
                            </label>
                          );
                        })}
                      </RadioGroup>
                    </div>
                  </div>
                ) : null}

                <div className="space-y-1.5">
                  <label
                    className="block font-medium text-muted-foreground text-xs"
                    htmlFor="orca-handoff-note"
                  >
                    <T>Handoff note (optional)</T>
                  </label>
                  <textarea
                    disabled={recovering}
                    id="orca-handoff-note"
                    rows={2}
                    value={recovering ? (data.current?.pendingNote ?? "") : note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={gt`e.g. Finish tests and follow through to MR merge`}
                    className="w-full rounded-md border border-input bg-background px-2.5 py-1.5 text-sm outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  />
                </div>

                <div className="space-y-2 pt-0.5 text-xs">
                  <label className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      checked={renameAfter}
                      onCheckedChange={(checked) => setRenameAfter(Boolean(checked))}
                    />
                    <T>Prefix original thread title with Bot and Item number</T>
                  </label>
                  <label className="flex cursor-pointer items-center gap-2">
                    <Checkbox
                      disabled={recovering}
                      checked={settleAfter && !recovering}
                      onCheckedChange={(checked) => setSettleAfter(Boolean(checked))}
                    />
                    <T>Settle original thread after handoff when idle</T>
                  </label>
                </div>
              </>
            )}
          </div>
        </DialogPanel>
        <DialogFooter>
          <Button variant="outline" size="sm" onClick={onClose} disabled={submitting}>
            <T>Cancel</T>
          </Button>
          <Button
            size="sm"
            onClick={handleSubmit}
            disabled={loading || submitting || !data?.available}
          >
            {submitting ? (
              <>
                <Spinner size="sm" />
                <T>Handing off…</T>
              </>
            ) : recovering ? (
              gt`Check original request`
            ) : activeBotName ? (
              gt`Hand off to ${{ bot: activeBotName }}`
            ) : (
              gt`Hand off to OrcaBot`
            )}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
