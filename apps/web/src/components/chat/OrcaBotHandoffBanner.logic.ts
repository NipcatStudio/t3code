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
    locked: token !== unlocked && (status.itemNumber !== null || reconcile),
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
