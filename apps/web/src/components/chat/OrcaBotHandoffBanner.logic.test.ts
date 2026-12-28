import { expect, it } from "vite-plus/test";
import {
  blocksOrcaTurn,
  orcaGuard,
  orcaBannerState,
  recentProgress,
} from "./OrcaBotHandoffBanner.logic";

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

it("blocks new turns during unavailable status while allowing answers and approval feedback", () => {
  expect(orcaGuard(null, "new", null, false)).toBeNull();
  const offline = orcaGuard(null, "one", null, true);
  for (const guard of [
    offline,
    orcaGuard(row, "one", null, false),
    orcaGuard({ handedOff: false }, "one", null, true),
  ]) {
    expect(blocksOrcaTurn(guard, "turn")).toBe(true);
    expect(blocksOrcaTurn(guard, "answer")).toBe(false);
    expect(blocksOrcaTurn(guard, "approval")).toBe(false);
  }
  expect(
    orcaGuard(
      { ...row, itemNumber: null, phase: "BLOCKED", failureCode: "confirmed_baseline_unavailable" },
      "one",
      null,
      false,
    ),
  ).toMatchObject({ locked: true, canReturn: false });
  const override = offline?.token ?? null;
  expect(blocksOrcaTurn(orcaGuard(null, "one", override, true), "turn")).toBe(false);
  expect(blocksOrcaTurn(orcaGuard(null, "two", override, true), "turn")).toBe(true);
  expect(blocksOrcaTurn(orcaGuard(row, "one", override, true), "turn")).toBe(true);
});
