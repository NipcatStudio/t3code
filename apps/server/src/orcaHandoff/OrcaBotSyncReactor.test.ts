import { describe, expect, it } from "@effect/vitest";

import { shouldAutoDigestOnSettle } from "./OrcaBotSyncReactor.ts";

describe("shouldAutoDigestOnSettle", () => {
  it("triggers only for bound, non-delegated, non-handed-off threads with assistant output", () => {
    expect(
      shouldAutoDigestOnSettle({
        effectiveMode: "bound",
        delegated: false,
        handedOff: false,
        hasAssistantReply: true,
      }),
    ).toBe(true);

    for (const override of [
      { effectiveMode: "disabled" as const },
      { effectiveMode: "unbound" as const },
      { delegated: true },
      { handedOff: true },
      { hasAssistantReply: false },
    ]) {
      expect(
        shouldAutoDigestOnSettle({
          effectiveMode: "bound",
          delegated: false,
          handedOff: false,
          hasAssistantReply: true,
          ...override,
        }),
      ).toBe(false);
    }
  });
});
