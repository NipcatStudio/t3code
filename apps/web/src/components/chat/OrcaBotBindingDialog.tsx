import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrcaBotBindingResponse } from "@t3tools/contracts/environmentHttp";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT } from "gt-react";
import { BotIcon, CheckCircle2Icon, Link2OffIcon, RefreshCwIcon } from "lucide-react";
import { useState } from "react";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  makeOrcaBotBindingKey,
  openOrcaBotBindingDialog,
  orcaBotBindingAtom,
  orcaBotBindingDialog,
  orcaBotBindingSetCommand,
  orcaBotDigestCommand,
} from "~/state/orcaHandoff";
import { DialogWindow } from "../DialogWindow";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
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
import { toastManager } from "../ui/toast";

export function OrcaBotBindingChip({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const key = makeOrcaBotBindingKey({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const result = useAtomValue(orcaBotBindingAtom(key));
  const data = AsyncResult.isSuccess(result) ? result.value : null;

  const isBound = data?.effectiveMode === "bound" && data.binding !== null;
  const isDisabled = data?.effectiveMode === "disabled";
  const label = isBound
    ? data.binding!.laneSlug
      ? `${data.binding!.botName} / ${data.binding!.laneSlug}`
      : data.binding!.botName
    : isDisabled
      ? gt`OrcaBot sync off`
      : gt`Link OrcaBot`;
  const tooltip = isBound
    ? gt`Synced with local OrcaBot (click to configure)`
    : isDisabled
      ? gt`OrcaBot auto-sync disabled for this thread (click to change)`
      : gt`Bind this thread to a local OrcaBot`;

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          onClick={() => openOrcaBotBindingDialog(threadRef)}
          aria-label={label}
          className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-md border border-border/60 bg-background/70 px-2 py-0.5 text-xs text-muted-foreground transition-colors hover:border-border hover:text-foreground focus-visible:outline-hidden focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
        />
      }
      label={tooltip}
    >
      {isDisabled ? (
        <Link2OffIcon className="size-3.5 opacity-60" aria-hidden />
      ) : (
        <BotIcon
          className={isBound ? "size-3.5 text-primary" : "size-3.5 opacity-70"}
          aria-hidden
        />
      )}
      {isBound ? <span className="max-w-28 truncate">{data.binding!.botName}</span> : null}
    </SharedTooltipTrigger>
  );
}

export function OrcaBotBindingDialogHost() {
  const request = useAtomValue(orcaBotBindingDialog.atom);
  if (request === null) return null;
  const close = () => orcaBotBindingDialog.close(request);
  return (
    <DialogWindow key={request.id} onWindowClosed={close}>
      <OrcaBotBindingDialog threadRef={request.threadRef} onClose={close} />
    </DialogWindow>
  );
}

function OrcaBotBindingDialog({
  threadRef,
  onClose,
}: {
  readonly threadRef: ScopedThreadRef;
  readonly onClose: () => void;
}) {
  const gt = useGT();
  const baseKey = makeOrcaBotBindingKey({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
  });
  const [selectedBot, setSelectedBot] = useState<string | undefined>(undefined);
  const queryKey = makeOrcaBotBindingKey({
    environmentId: threadRef.environmentId,
    threadId: threadRef.threadId,
    ...(selectedBot ? { bot: selectedBot } : {}),
  });
  const refresh = useAtomRefresh(orcaBotBindingAtom(queryKey));
  const result = useAtomValue(orcaBotBindingAtom(queryKey));

  const loading = AsyncResult.isInitial(result) || AsyncResult.isWaiting(result);
  const data: OrcaBotBindingResponse | null = AsyncResult.isSuccess(result) ? result.value : null;
  const loadError = AsyncResult.isFailure(result)
    ? (() => {
        const err = squashAtomCommandFailure({ cause: result.cause });
        return err instanceof Error ? err.message : String(err);
      })()
    : null;

  const [mode, setMode] = useState<"inherit" | "bound" | "disabled" | null>(null);
  const [pickedLane, setPickedLane] = useState<string | undefined>(undefined);
  const [setProjectDefault, setSetProjectDefault] = useState(false);
  const [clearProjectDefault, setClearProjectDefault] = useState(false);
  const [saving, setSaving] = useState(false);
  const [syncing, setSyncing] = useState(false);

  const effectiveThreadMode = mode ?? data?.threadMode ?? "inherit";
  const activeBotId =
    selectedBot ?? data?.binding?.botId ?? data?.projectDefault?.botId ?? data?.bots[0]?.botId;
  const activeLaneSlug =
    pickedLane !== undefined
      ? pickedLane
      : data?.binding?.botId === activeBotId
        ? (data?.binding?.laneSlug ?? "")
        : "";
  const isDirty =
    data !== null &&
    (effectiveThreadMode !== data.threadMode ||
      setProjectDefault ||
      clearProjectDefault ||
      (effectiveThreadMode === "bound" &&
        (activeBotId !== data.binding?.botId ||
          (activeLaneSlug || null) !== (data.binding?.laneSlug ?? null))));

  const savedBotAvailable =
    data !== null &&
    data.effectiveMode === "bound" &&
    data.orcaError === null &&
    data.binding !== null &&
    data.bots.some((b) => b.botId === data.binding?.botId);

  const refreshBaseBindingAtom = () => {
    if (queryKey === baseKey) {
      refresh();
      return;
    }
    appAtomRegistry.refresh(orcaBotBindingAtom(baseKey));
  };

  const handleSave = () => {
    if (!data || saving || syncing) return;
    if ((effectiveThreadMode === "bound" || setProjectDefault) && !activeBotId) {
      toastManager.add({ type: "warning", title: gt`Choose a local OrcaBot first.` });
      return;
    }
    setSaving(true);
    void runAtomCommand(appAtomRegistry, orcaBotBindingSetCommand, {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      mode: effectiveThreadMode,
      ...(effectiveThreadMode === "bound" || setProjectDefault
        ? {
            ...(activeBotId ? { bot: activeBotId } : {}),
            lane: activeLaneSlug || null,
          }
        : {}),
      ...(setProjectDefault ? { setProjectDefault: true } : {}),
      ...(clearProjectDefault ? { clearProjectDefault: true } : {}),
    }).then((res) => {
      setSaving(false);
      if (res._tag === "Failure") {
        if (isAtomCommandInterrupted(res)) return;
        const err = squashAtomCommandFailure(res);
        toastManager.add({
          type: "error",
          title: gt`Could not save OrcaBot binding`,
          description: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      refreshBaseBindingAtom();
      toastManager.add({
        type: "success",
        title: gt`OrcaBot binding updated`,
      });
      onClose();
    });
  };

  const handleSyncNow = () => {
    if (!savedBotAvailable || syncing || saving || isDirty) return;
    setSyncing(true);
    void runAtomCommand(appAtomRegistry, orcaBotDigestCommand, {
      environmentId: threadRef.environmentId,
      threadId: threadRef.threadId,
      kind: "manual",
    }).then((res) => {
      setSyncing(false);
      if (res._tag === "Failure") {
        if (isAtomCommandInterrupted(res)) return;
        const err = squashAtomCommandFailure(res);
        toastManager.add({
          type: "error",
          title: gt`Sync to OrcaBot failed`,
          description: err instanceof Error ? err.message : String(err),
        });
        return;
      }
      refreshBaseBindingAtom();
      const val = res.value;
      if (!val.ok) {
        toastManager.add({
          type: "warning",
          title: gt`OrcaBot sync did not finish`,
          description: val.error ?? val.failureCode ?? val.action,
        });
        return;
      }
      toastManager.add({
        type: "success",
        title:
          val.action === "noop_already_synced"
            ? gt`Already up to date`
            : gt`Synced summary to OrcaBot`,
        description: val.itemNumber ? `${val.botName} (#${val.itemNumber})` : val.botName,
      });
    });
  };

  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogPopup className="max-w-lg">
        <DialogHeader>
          <DialogTitle>
            <span className="flex items-center gap-2">
              <BotIcon className="size-4 text-primary" aria-hidden />
              {gt`Link OrcaBot`}
            </span>
          </DialogTitle>
          <DialogDescription>
            {gt`Bind a local OrcaBot (e.g. 哦鲸鲸, Mornye) for lightweight non-takeover memory and ledger sync. Cross-machine bots are blocked from automatic sync.`}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <div className="space-y-4">
            {loading ? (
              <div className="flex items-center gap-2 py-6 text-sm text-muted-foreground">
                <Spinner />
                <span>{gt`Loading local OrcaBot bindings…`}</span>
              </div>
            ) : loadError ? (
              <div className="rounded-md border border-destructive/40 bg-destructive/10 p-3 text-sm text-destructive">
                {loadError}
              </div>
            ) : data ? (
              <>
                <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <Badge
                    variant={data.effectiveMode === "bound" ? "secondary" : "outline"}
                    size="sm"
                  >
                    {data.effectiveMode === "bound"
                      ? gt`Active`
                      : data.effectiveMode === "disabled"
                        ? gt`Disabled`
                        : gt`Unbound`}
                  </Badge>
                  {data.projectDefault ? (
                    <span>
                      {gt`Project default`}: {data.projectDefault.botName}
                      {data.projectDefault.laneSlug ? ` / ${data.projectDefault.laneSlug}` : ""}
                    </span>
                  ) : (
                    <span>{gt`No project default configured`}</span>
                  )}
                </div>

                {data.orcaError ? (
                  <div className="rounded-md border border-destructive/40 bg-destructive/10 p-2.5 text-xs text-destructive">
                    {data.orcaError}
                  </div>
                ) : null}

                <RadioGroup
                  value={effectiveThreadMode}
                  onValueChange={(value) => {
                    if (value === "inherit" || value === "bound" || value === "disabled") {
                      setMode(value);
                    }
                  }}
                >
                  <div className="space-y-2">
                    <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 p-2 text-sm">
                      <Radio value="inherit" />
                      <span>{gt`Follow project default`}</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 p-2 text-sm">
                      <Radio value="bound" />
                      <span>{gt`Override with a local OrcaBot for this thread`}</span>
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 rounded-md border border-border/60 p-2 text-sm">
                      <Radio value="disabled" />
                      <span>{gt`Do not auto-sync this thread`}</span>
                    </label>
                  </div>
                </RadioGroup>

                {effectiveThreadMode === "bound" || setProjectDefault ? (
                  <div className="space-y-3 rounded-md border border-border/60 bg-muted/20 p-3">
                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">{gt`Local Bot`}</div>
                      <RadioGroup
                        value={activeBotId ?? ""}
                        onValueChange={(val) => {
                          setSelectedBot(String(val));
                          setPickedLane("");
                        }}
                      >
                        <div className="flex flex-wrap gap-3">
                          {data.bots.map((bot) => (
                            <label
                              key={bot.botId}
                              className="flex cursor-pointer items-center gap-1.5 text-sm"
                            >
                              <Radio value={bot.botId} />
                              <span>{bot.name}</span>
                            </label>
                          ))}
                        </div>
                      </RadioGroup>
                    </div>
                    {data.lanes.length > 0 ? (
                      <div className="space-y-1.5">
                        <div className="text-xs font-medium text-muted-foreground">{gt`Target Lane`}</div>
                        <div className="max-h-36 overflow-y-auto pr-1">
                          <RadioGroup
                            value={activeLaneSlug}
                            onValueChange={(val) => setPickedLane(String(val))}
                          >
                            <div className="space-y-1">
                              <label className="flex cursor-pointer items-center gap-1.5 text-xs">
                                <Radio value="" />
                                <span>{gt`Auto-match lane`}</span>
                              </label>
                              {data.lanes.map((lane) => (
                                <label
                                  key={lane.id}
                                  className="flex cursor-pointer items-center gap-1.5 text-xs"
                                >
                                  <Radio value={lane.slug} />
                                  <span>
                                    {lane.slug} · {lane.name}
                                  </span>
                                </label>
                              ))}
                            </div>
                          </RadioGroup>
                        </div>
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    checked={setProjectDefault}
                    onCheckedChange={(checked) => {
                      const next = checked === true;
                      setSetProjectDefault(next);
                      if (next) setClearProjectDefault(false);
                    }}
                  />
                  <span>{gt`Also set as default for new threads in this project`}</span>
                </label>

                {data.projectDefault ? (
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-muted-foreground">
                    <Checkbox
                      checked={clearProjectDefault}
                      onCheckedChange={(checked) => {
                        const next = checked === true;
                        setClearProjectDefault(next);
                        if (next) setSetProjectDefault(false);
                      }}
                    />
                    <span>{gt`Clear project default OrcaBot`}</span>
                  </label>
                ) : null}

                {data.lastDigest?.lastItemNumber ? (
                  <div className="flex items-center gap-1.5 text-xs text-muted-foreground">
                    <CheckCircle2Icon className="size-3.5 text-primary" aria-hidden />
                    <span>
                      {gt`Last sync`}: {data.lastDigest.botName ?? ""} #
                      {data.lastDigest.lastItemNumber}
                    </span>
                  </div>
                ) : null}
              </>
            ) : null}
          </div>
        </DialogPanel>
        <DialogFooter>
          <div className="flex w-full items-center justify-between gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={!savedBotAvailable || syncing || saving || isDirty}
              onClick={handleSyncNow}
            >
              <RefreshCwIcon className="size-3.5" aria-hidden />
              {syncing ? gt`Syncing…` : gt`Sync summary now`}
            </Button>
            <div className="flex items-center gap-2">
              <Button variant="ghost" size="sm" onClick={onClose}>
                {gt`Cancel`}
              </Button>
              <Button size="sm" disabled={!data || saving || syncing} onClick={handleSave}>
                {saving ? gt`Saving…` : gt`Save`}
              </Button>
            </div>
          </div>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
