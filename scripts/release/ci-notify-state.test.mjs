import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { classifyNotification } from "./ci-notify-state.mjs";
import {
  buildSha256Sums,
  computeMacNonManifestSetHash,
  macAssetNames,
  readNotificationSnapshot,
  stampLatestMacManifest,
  updateDownloadBlock,
} from "./nipcat-mac-race.mjs";

const tag = "v0.1.18-nipcat.10";
const sha = (text) => "sha256:" + createHash("sha256").update(text).digest("hex");
function fixture({ win = true, mac = true } = {}) {
  const names = macAssetNames(tag);
  const winNames = [names.winExe, names.winExe + ".blockmap", "latest.yml"];
  const assets = [
    ...(win ? winNames : []), ...(mac ? names.all : []),
  ].map((name, i) => ({ id: i + 1, name, size: 10, state: "uploaded", digest: sha(name) }));
  const macDigests = new Map(assets.filter((a) => names.nonManifest.includes(a.name)).map((a) => [a.name, a.digest]));
  const manifest = mac ? stampLatestMacManifest("version: 0.1.18-nipcat.10", computeMacNonManifestSetHash(macDigests, names)) : "";
  const latest = assets.find((a) => a.name === names.latestMac);
  if (latest) latest.digest = sha(manifest);
  const body = updateDownloadBlock("", assets.map((a) => a.name), tag);
  assets.push({id: 999, name: "SHA256SUMS.txt", size: 10, state: "uploaded", digest: sha(buildSha256Sums(assets))});
  const calls = [];
  const client = async (path, method = "GET") => {
    calls.push(method);
    assert.equal(path, "releases/tags/" + tag);
    return {id: 1, draft: false, tag_name: tag, assets, body};
  };
  client.assetText = async (asset) => {
    assert.equal(asset.name, names.latestMac);
    return manifest;
  };
  return {client, calls};
}

test("full release verifies both platforms and performs only GET", async () => {
  const {client,calls} = fixture();
  const result = await readNotificationSnapshot({tag,client});
  assert.equal(result.complete, true);
  assert.deepEqual(calls, ["GET"]);
});
test("Mac-only release is never a full release", async () => {
  const {client} = fixture({win: false});
  const result = await readNotificationSnapshot({tag,client});
  assert.equal(result.macReady,true);
  assert.equal(result.complete,false);
});
test("Windows-only release remains partial", async () => {
  const {client} = fixture({mac:false});
  const result = await readNotificationSnapshot({tag,client});
  assert.equal(result.winReady,true);
  assert.equal(result.complete,false);
});
test("Windows published and Mac scheduled suppresses incomplete success", () => {
  assert.equal(classifyNotification({NOTIFY_FLOW:"release",NOTIFY_MAC_QUEUED:"true",NOTIFY_MAC_RESULT:"failure"}, {winReady:true,macReady:false}).state,"pending");
});
test("dispatch failure is actionable", () => {
  assert.equal(classifyNotification({NOTIFY_FLOW:"release",NOTIFY_MAC_QUEUED:"false"}, {winReady:true,macReady:false}).state,"failed");
});
test("cancelled hosted route is silent while recovery may run", () => {
  assert.equal(classifyNotification({NOTIFY_FLOW:"backfill",NOTIFY_MAC_RESULT:"cancelled",NOTIFY_CLOUD_ATTEMPT:"2"}, {winReady:true}).state,"silent");
});
test("private/hosted failure superseded by verified assets", () => {
  assert.equal(classifyNotification({NOTIFY_FLOW:"backfill",NOTIFY_MAC_RESULT:"failure"}, {complete:true}).state,"complete");
});
test("missing verification is unknown, independent failure remains factual", () => {
  assert.equal(classifyNotification({NOTIFY_FLOW:"release",NOTIFY_PUBLISH_RESULT:"success"}, undefined,true).state,"unknown");
  assert.equal(classifyNotification({NOTIFY_FLOW:"release",NOTIFY_PREPARE_RESULT:"failure"}, undefined,true).state,"failed");
});
test("Mac assets without finalized checksum are not complete", () => {
  assert.equal(classifyNotification({NOTIFY_FLOW:"backfill",NOTIFY_UPLOAD_RESULT:"failure"}, {winReady:true,macReady:true,finalized:false}).state,"failed");
});
