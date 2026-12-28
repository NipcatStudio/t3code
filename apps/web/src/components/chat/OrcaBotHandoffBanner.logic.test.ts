import { expect, it } from "vite-plus/test";
import { orcaBannerState, recentProgress } from "./OrcaBotHandoffBanner.logic";

const row = {
  handedOff: true,
  revision: 2,
  phase: "SUBMITTED",
  botName: "bot",
  lane: null,
  itemNumber: 7,
  itemStatus: null,
  failureCode: null,
  ackVerified: false,
  needsYou: false,
  offline: false,
  lastObservedAt: null,
  latestEvents: [],
  botSummary: null,
  git: null,
  partialSnapshot: false,
  returnThreadId: null,
  returnRequested: false,
  returnBrief: null,
  exclusiveWriteAvailable: false,
} as const;
it("hides ordinary threads and scopes the send override to one environment, thread and revision", () => {
  expect(orcaBannerState({ handedOff: false }, "t", null)).toBeNull();
  const view = orcaBannerState(row, "env:t", null);
  expect(view).toMatchObject({ locked: true, canReturn: true });
  const unlock = view?.token ?? null;
  expect(orcaBannerState(row, "env:t", unlock)?.locked).toBe(false);
  expect(orcaBannerState(row, "other:t", unlock)?.locked).toBe(true);
  expect(orcaBannerState({ ...row, revision: 3, offline: true }, "env:t", unlock)?.locked).toBe(
    true,
  );
  expect(
    orcaBannerState({ ...row, phase: "RECONCILING", itemNumber: null }, "env:t", null),
  ).toMatchObject({ locked: true, canReturn: false });
  expect(
    orcaBannerState({ ...row, phase: "BLOCKED", itemNumber: null }, "env:t", null)?.locked,
  ).toBe(false);
});
it("prefers verified progress and excludes owner specifications from the fallback", () => {
  const latestEvents = [
    { id: 1, byBot: false, kind: "commented", text: "context" },
    { id: 2, byBot: false, kind: "commented", text: "[验收规格]\\nrequest" },
  ];
  expect(recentProgress({ ...row, latestEvents })).toBe("context");
  expect(recentProgress({ ...row, latestEvents, botSummary: "verified" })).toBe("verified");
});
