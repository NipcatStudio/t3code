import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as ConfigProvider from "effect/ConfigProvider";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { it, expect } from "@effect/vitest";
import type { HandoffRecordV1 } from "./OrcaHandoffStore.ts";
import { makeBridge, receiptUpdate, stdinRequest } from "./http.ts";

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
