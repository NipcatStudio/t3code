import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ConfigProvider from "effect/ConfigProvider";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import type { HandoffRecordV1 } from "./OrcaHandoffStore.ts";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import { eligibleForHandoff, checkoutKind } from "./OrcaHandoffSnapshot.ts";
import { matchesPending, makeBridge, receiptUpdate, stdinRequest } from "./http.ts";

const row: HandoffRecordV1 = {
  schemaVersion: 1,
  handoffId: "handoff",
  revision: 1,
  sourceRef: { threadId: "t", projectId: "p" },
  targetRef: { botId: "b", botName: "bot", laneId: null, laneName: null, laneSlug: null },
  itemUid: null,
  itemNumber: null,
  snapshotId: "id",
  snapshotDigest: "digest",
  authority: "T3",
  phase: "PREPARING",
  operationId: "op",
  requestKey: "key",
  operationDigest: "material",
  itemVersion: null,
  lastEventId: null,
  failureCode: null,
  timingsMs: {},
  updatedAt: "",
  confirmed: null,
};
const payload = stdinRequest({ note: "private", schemaVersion: 1 }, row, false);
const result = {
  ...payload.operation,
  sourceId: "t3:t",
  ok: true,
  phase: "SUBMITTED",
  itemUid: "uid",
  itemNumber: 42,
  itemVersion: 5,
  lastEventId: 9,
};

it("records submission without transferring authority and passes the last confirmation into follow-ups", () => {
  const delivery = receiptUpdate(row, result, { bridge: 10 });
  expect(delivery).toMatchObject({
    phase: "SUBMITTED",
    authority: "T3",
    itemUid: "uid",
    itemNumber: 42,
    itemVersion: 5,
    lastEventId: 9,
  });
  const next = stdinRequest({}, delivery, true);
  expect(next.operation.previous?.operationDigest).toBe("material");
  expect(next.operation.requestKey).toBe("key");
  expect(next.operation.retry).toBe(true);
});
it("distinguishes blocked writes from missing, uncertain and unrelated receipts", () => {
  for (const raw of [
    {},
    { ...result, operationId: "other" },
    { ...result, itemUid: null },
    { ...result, ok: false, phase: "RECONCILING", failureCode: "OUTCOME_UNKNOWN" },
  ]) {
    expect(receiptUpdate(row, raw, {})).toMatchObject({
      phase: "RECONCILING",
      requestKey: "key",
      failureCode: "OUTCOME_UNKNOWN",
    });
  }
  expect(
    receiptUpdate(
      row,
      { ...payload.operation, ok: false, phase: "BLOCKED", failureCode: "conflict_closed" },
      {},
    ),
  ).toMatchObject({
    phase: "BLOCKED",
    failureCode: "conflict_closed",
    confirmed: null,
  });
});

it.live("passes the packet on stdin and preserves structured nonzero outcomes", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const script = yield* fs.makeTempFileScoped({ suffix: ".py" });
    yield* fs.writeFileString(
      script,
      `import sys, json
assert sys.argv[1:] == ["submit-snapshot", "--json"]
data = json.load(sys.stdin)
print(json.dumps(dict(phase="RECONCILING", ok=False, size=len(data["testMessage"]), requestKey=data["operation"]["requestKey"])))
sys.exit(1)
`,
    );
    const bridge = yield* makeBridge.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_ORCA_HANDOFF_SCRIPT: script })),
      ),
    );
    const raw = yield* bridge.submit({
      testMessage: "中文".repeat(50000),
      operation: payload.operation,
    });
    expect(raw).toEqual({ ok: false, phase: "RECONCILING", size: 100000, requestKey: "key" });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("rejects nonzero or ok:false outcomes for binding-get and binding-set", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const script = yield* fs.makeTempFileScoped({ suffix: ".py" });
    yield* fs.writeFileString(
      script,
      `import sys, json
cmd = sys.argv[1]
if cmd == "binding-get":
    print(json.dumps({"ok": False, "error": "bridge_denied"}))
    sys.exit(1)
print(json.dumps({"ok": True}))
sys.exit(3)
`,
    );
    const bridge = yield* makeBridge.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_ORCA_HANDOFF_SCRIPT: script })),
      ),
    );
    const getErr = yield* bridge.call("binding-get", { threadId: "t" }).pipe(Effect.flip);
    expect(getErr.message).toBe("bridge_denied");
    const setErr = yield* bridge.call("binding-set", { threadId: "t" }).pipe(Effect.flip);
    expect(setErr.message).toContain("exit 3");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.live("prefers failureCode over stderr when error field is absent", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const script = yield* fs.makeTempFileScoped({ suffix: ".py" });
    yield* fs.writeFileString(
      script,
      `import sys, json
print(json.dumps({"ok": False, "failureCode": "already_handed_off"}))
print("noisy stderr", file=sys.stderr)
sys.exit(1)
`,
    );
    const bridge = yield* makeBridge.pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_ORCA_HANDOFF_SCRIPT: script })),
      ),
    );
    const err = yield* bridge.call("binding-get", { threadId: "t" }).pipe(Effect.flip);
    expect(err.message).toBe("already_handed_off");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it("requires an explicit replay with the original bot, lane and note", () => {
  const pending: HandoffRecordV1 = {
    ...row,
    pendingOperation: {
      operationId: "op",
      requestKey: "key",
      materialDigest: "material",
      snapshotId: "s",
      snapshotDigest: "d",
      stage: "prepared",
      note: "note",
      target: { ...row.targetRef, laneId: "1", laneSlug: "lane" },
      expectedVersion: null,
      writeMethod: null,
      workspacePath: "/p",
      worktreePath: "/p",
      branch: null,
      headSha: null,
      partialSnapshot: true,
    },
  };
  const input = { threadId: ThreadId.make("t"), retryOriginal: true, revision: 1 };
  expect(matchesPending(pending, input)).toBe(true);
  expect(matchesPending(pending, { ...input, bot: "b", lane: "lane", note: "note" })).toBe(true);
  for (const update of [
    { retryOriginal: false },
    { note: "different" },
    { bot: "other" },
    { lane: "other" },
  ]) {
    expect(matchesPending(pending, { ...input, ...update })).toBe(false);
  }
});
it("rejects moving, archived, restricted and provider-managed threads", () => {
  const source = {
    lineage: { relationshipToParent: null },
    creationSource: "web",
    archivedAt: null,
  };
  const eligible = (changes: Record<string, unknown>) =>
    eligibleForHandoff({ ...source, ...changes } as Parameters<typeof eligibleForHandoff>[0]);
  expect(eligible({})).toBe(true);
  for (const change of [
    { handoff: { state: "departing" } },
    { handoff: { state: "departed" } },
    { archivedAt: "past" },
    { linkOrigin: { access: "approval-required" } },
    { lineage: { relationshipToParent: "subagent" }, creationSource: "provider" },
  ]) {
    expect(eligible(change)).toBe(false);
  }
  expect(eligible({ linkOrigin: { access: "full-access" } })).toBe(true);
});
it("keeps main checkout identity and classifies managed worktrees only with evidence", () => {
  expect(checkoutKind("main-checkout", true, true)).toBe("main-checkout");
  expect(checkoutKind("external-worktree", true, false)).toBe("t3-managed");
  expect(checkoutKind("external-worktree", false, true)).toBe("orca-managed");
  expect(checkoutKind("external-worktree", false, false)).toBe("external-worktree");
});
