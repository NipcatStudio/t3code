import type { OrcaHandoffStatusResponse } from "@t3tools/contracts/environmentHttp";

type Present = Extract<OrcaHandoffStatusResponse, { handedOff: true }>;
export function orcaBannerState(
  status: OrcaHandoffStatusResponse | null,
  key: string | null,
  unlocked: string | null,
) {
  if (!status?.handedOff || key === null) return null;
  const token = key + "\0" + status.revision;
  const reconcile = status.phase === "PREPARING" || status.phase === "RECONCILING";
  return {
    status,
    token,
    reconcile,
    canReturn: !reconcile && status.itemNumber !== null,
    locked:
      token !== unlocked &&
      (status.itemNumber !== null ||
        reconcile ||
        status.failureCode === "confirmed_baseline_unavailable"),
  };
}
export function recentProgress(status: Pick<Present, "botSummary" | "latestEvents">) {
  return (
    status.botSummary ??
    status.latestEvents.findLast((event) => event.text && !event.text.startsWith("[验收规格]"))
      ?.text ??
    null
  );
}

export function orcaGuard(
  status: OrcaHandoffStatusResponse | null,
  key: string | null,
  unlocked: string | null,
  known: boolean,
) {
  const view = orcaBannerState(status, key, unlocked);
  if (view || !known || key === null) return view;
  const token = key + "\0unavailable";
  return { token, locked: unlocked !== token, status: null, canReturn: false, reconcile: false };
}

export function blocksOrcaTurn(
  guard: ReturnType<typeof orcaGuard>,
  intent: "turn" | "answer" | "approval",
) {
  return intent === "turn" && guard?.locked === true;
}
