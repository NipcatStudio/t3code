// oxlint-disable effecttsgo/node-builtin-import -- Standalone Node release scripts run without Effect runtime.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

import {
  buildSha256Sums,
  checkReleaseReady,
  computeMacNonManifestSetHash,
  finalizeRelease,
  macAssetNames,
  publish,
  readRelease,
  reconcile,
  stampDirectoryLatestMac,
  stampLatestMacManifest,
  updateDownloadBlock,
  watchPrivate,
} from "./nipcat-mac-race.mjs";
import { routeMac } from "./nipcat-mac-runner-route.mjs";

const TAG = "v0.1.18-nipcat.10";
const FIXED_NOW_ISO = "2026-12-30T00:00:00.000Z";
const FIXED_STALE_ISO = "2026-12-29T23:00:00.000Z";
const FIXED_NOW_MS = Date.parse(FIXED_NOW_ISO);
const isoFromOffsetMs = (baseHour: number, offsetMs: number) => {
  const totalSec = Math.floor(offsetMs / 1_000);
  const hh = String(baseHour + Math.floor(totalSec / 3_600)).padStart(2, "0");
  const mm = String(Math.floor((totalSec % 3_600) / 60)).padStart(2, "0");
  const ss = String(totalSec % 60).padStart(2, "0");
  return `2026-12-30T${hh}:${mm}:${ss}.000Z`;
};

const sha = (content: string | Buffer) =>
  `sha256:${NodeCrypto.createHash("sha256").update(content).digest("hex")}`;
const sha512 = (content: string | Buffer) =>
  NodeCrypto.createHash("sha512").update(content).digest("base64");

type MockAsset = {
  id: number;
  name: string;
  size: number;
  state: string;
  digest: string | null;
  updated_at: string;
  body?: string | undefined;
};

const jsonResponse = (body: unknown, status = 200) =>
  new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });

function makeStampedManifest(
  tag: string,
  digestFor: (name: string) => string,
  options?: {
    metaFor?: (name: string) => { sha512: string; size: number };
    releaseDate?: string;
  },
) {
  const names = macAssetNames(tag);
  const digestMap = new Map(names.nonManifest.map((name) => [name, digestFor(name)]));
  const setHash = computeMacNonManifestSetHash(digestMap, names)!;
  const metaFor =
    options?.metaFor ??
    ((name: string) => ({
      sha512: sha512(digestFor(name)),
      size: 12,
    }));
  const zipMeta = metaFor(names.zip);
  const dmgMeta = metaFor(names.dmg);
  const releaseDate = options?.releaseDate ?? "2026-12-30T00:00:00.000Z";
  const raw = [
    `version: ${tag.slice(1)}`,
    "files:",
    `  - url: ${names.zip}`,
    `    sha512: ${zipMeta.sha512}`,
    `    size: ${zipMeta.size}`,
    `  - url: ${names.dmg}`,
    `    sha512: ${dmgMeta.sha512}`,
    `    size: ${dmgMeta.size}`,
    `path: ${names.zip}`,
    `sha512: ${zipMeta.sha512}`,
    `releaseDate: '${releaseDate}'`,
    "",
  ].join("\n");
  return stampLatestMacManifest(raw, setHash);
}

function makeMockMacAssets(
  tag: string,
  digestFor: (name: string) => string,
  startId: number,
  updatedAt: string,
  options?: {
    metaFor?: (name: string) => { sha512: string; size: number };
    releaseDate?: string;
  },
): Array<MockAsset> {
  const names = macAssetNames(tag);
  const manifestBody = makeStampedManifest(tag, digestFor, options);
  return names.all.map((name, idx) =>
    name === "latest-mac.yml"
      ? {
          id: startId + idx,
          name,
          size: manifestBody.length,
          state: "uploaded",
          digest: sha(manifestBody),
          updated_at: updatedAt,
          body: manifestBody,
        }
      : {
          id: startId + idx,
          name,
          size: options?.metaFor ? options.metaFor(name).size : 12,
          state: "uploaded",
          digest: digestFor(name),
          updated_at: updatedAt,
        },
  );
}

function maybeServeAsset(url: string, method: string, assets: ReadonlyArray<MockAsset>) {
  if (method === "GET" && url.includes("/releases/assets/")) {
    const id = Number(url.split("/").pop());
    const asset = assets.find((entry) => entry.id === id);
    if (!asset) {
      return jsonResponse({ message: "Not Found" }, 404);
    }
    return new Response(asset.body ?? "", { status: 200 });
  }
  return undefined;
}

function makeTempAssets(tag: string, salt = "data", releaseDate = "2026-12-30T00:00:00.000Z") {
  const names = macAssetNames(tag);
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-mac-race-"));
  const localDigests = new Map<string, string>();
  const localMeta = new Map<string, { sha512: string; size: number }>();
  for (const name of names.nonManifest) {
    const content = Buffer.from(`${salt}:${name}`, "utf8");
    NodeFS.writeFileSync(NodePath.join(dir, name), content);
    localDigests.set(name, sha(content));
    localMeta.set(name, { sha512: sha512(content), size: content.length });
  }
  const manifestBody = makeStampedManifest(tag, (name) => localDigests.get(name)!, {
    metaFor: (name) => localMeta.get(name)!,
    releaseDate,
  });
  NodeFS.writeFileSync(NodePath.join(dir, "latest-mac.yml"), manifestBody, "utf8");
  localDigests.set("latest-mac.yml", sha(manifestBody));
  return { names, dir, localDigests, localMeta };
}

describe("nipcat-mac-runner-route", () => {
  it("routes online idle runner to private_runner and offline runner to race", async () => {
    const dispatched: Array<unknown> = [];
    const online = await routeMac({
      builderRepo: "NipcatStudio/orca-mac-runner",
      builderToken: "tok",
      dispatch: { tag: TAG, commit_sha: "a".repeat(40) },
      request: async (url, init) => {
        if (String(url).includes("/actions/runners")) {
          return jsonResponse({
            total_count: 1,
            runners: [
              {
                name: "mac-air",
                status: "online",
                busy: false,
                labels: [{ name: "self-hosted" }, { name: "macOS" }, { name: "ARM64" }],
              },
            ],
          });
        }
        dispatched.push(JSON.parse(String(init?.body)));
        return jsonResponse(undefined, 204);
      },
    });
    expect(online.route).toBe("private_runner");
    expect(dispatched).toHaveLength(1);

    const offline = await routeMac({
      builderRepo: "NipcatStudio/orca-mac-runner",
      builderToken: "tok",
      dispatch: { tag: TAG, commit_sha: "a".repeat(40) },
      request: async (url) => {
        if (String(url).includes("/actions/runners")) {
          return jsonResponse({
            total_count: 1,
            runners: [
              {
                name: "mac-air",
                status: "offline",
                busy: false,
                labels: [{ name: "self-hosted" }, { name: "macOS" }, { name: "ARM64" }],
              },
            ],
          });
        }
        return jsonResponse(undefined, 204);
      },
    });
    expect(offline.route).toBe("race");
  });

  it("refuses routing back into the public t3code repo", async () => {
    const res = await routeMac({
      builderRepo: "NipcatStudio/t3code",
      builderToken: "tok",
      dispatch: { tag: TAG },
    });
    expect(res.route).toBe("cloud");
  });
});

describe("nipcat-mac-race", () => {
  it("cleans premature latest-mac.yml even when dmg+zip exist without blockmaps, uploads latest-mac.yml last, and finalizes SHA+notes", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      const actions: Array<string> = [];
      let releaseBody = [
        "### 下载",
        "<!-- nipcat-downloads:start -->",
        `- **Windows x64**：\`${names.winExe}\` 已就绪。`,
        "- **macOS (Apple Silicon)**：构建补齐中。",
        "<!-- nipcat-downloads:end -->",
      ].join("\n");
      let nextId = 100;
      const assets: Array<MockAsset> = [
        {
          id: 1,
          name: names.winExe,
          size: 100,
          state: "uploaded",
          digest: sha("win-exe"),
          updated_at: FIXED_NOW_ISO,
        },
        {
          id: 2,
          name: names.dmg,
          size: 12,
          state: "uploaded",
          digest: localDigests.get(names.dmg)!,
          updated_at: FIXED_NOW_ISO,
        },
        {
          id: 3,
          name: names.zip,
          size: 12,
          state: "uploaded",
          digest: localDigests.get(names.zip)!,
          updated_at: FIXED_NOW_ISO,
        },
        {
          id: 4,
          name: "latest-mac.yml",
          size: 50,
          state: "uploaded",
          digest: sha("premature"),
          updated_at: FIXED_NOW_ISO,
        },
        {
          id: 5,
          name: "SHA256SUMS.txt",
          size: 40,
          state: "uploaded",
          digest: sha("old-sums"),
          updated_at: FIXED_NOW_ISO,
        },
      ];
      let uploadedSums = "";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              actions.push(`DELETE:${assets[idx]!.name}`);
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            if (name === "SHA256SUMS.txt") {
              uploadedSums = buf.toString("utf8");
            }
            actions.push(`POST:${name}`);
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: FIXED_NOW_ISO,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH" && u.endsWith("/releases/7")) {
            releaseBody = JSON.parse(String(init?.body)).body;
            actions.push("PATCH:body");
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      expect(actions[0]).toBe("DELETE:latest-mac.yml");
      expect(actions.filter((a) => a.startsWith("POST:"))).toEqual([
        `POST:${names.dmgBlockmap}`,
        `POST:${names.zipBlockmap}`,
        "POST:latest-mac.yml",
        "POST:SHA256SUMS.txt",
      ]);
      expect(uploadedSums).toContain(names.winExe);
      expect(uploadedSums).toContain(names.dmg);
      expect(uploadedSums).toContain(localDigests.get("latest-mac.yml")!.slice(7));
      expect(releaseBody).toContain(`\`${names.dmg}\` 与 \`${names.zip}\` 已就绪。`);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("takes over orphaned mismatched-digest assets and fresh 0-byte starter assets coherently after quiescence", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      const deleted: Array<string> = [];
      const uploaded: Array<string> = [];
      let nextId = 50;
      const startMs = FIXED_NOW_MS;
      let clockMs = startMs;
      const assets: Array<MockAsset> = [
        {
          id: 1,
          name: names.dmg,
          size: 99,
          state: "uploaded",
          digest: sha("dead-private-dmg"),
          updated_at: FIXED_NOW_ISO,
        },
        {
          id: 2,
          name: names.zip,
          size: 0,
          state: "starter",
          digest: null,
          updated_at: FIXED_NOW_ISO,
        },
      ];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        now: () => clockMs,
        pause: async (ms) => {
          clockMs += ms;
        },
        waitMs: 15_000,
        maxQuiescencePolls: 2,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              deleted.push(assets[idx]!.name);
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            uploaded.push(name);
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: FIXED_NOW_ISO,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      expect(deleted).toEqual([names.dmg, names.zip]);
      expect(uploaded).toEqual([...names.all, "SHA256SUMS.txt"]);
      expect(assets.find((a) => a.name === names.dmg)?.digest).toBe(localDigests.get(names.dmg));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("finalizes missing SHA256SUMS.txt and stale notes even when all 5 macOS files already exist", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      let releaseBody = [
        "<!-- nipcat-downloads:start -->",
        "- **Windows x64**：待补跑",
        "- **macOS (Apple Silicon)**：构建补齐中。",
        "<!-- nipcat-downloads:end -->",
      ].join("\n");
      const assets = makeMockMacAssets(TAG, (name) => localDigests.get(name)!, 1, FIXED_NOW_ISO);
      let postedSums = "";
      let patched = false;

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET") {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "POST" && u.includes("SHA256SUMS.txt")) {
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            postedSums = buf.toString("utf8");
            assets.push({
              id: 99,
              name: "SHA256SUMS.txt",
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: FIXED_NOW_ISO,
            });
            return jsonResponse({ id: 99 }, 201);
          }
          if (method === "PATCH") {
            patched = true;
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(false);
      expect(postedSums).toContain(names.dmg);
      expect(patched).toBe(true);
      expect(releaseBody).toContain(`\`${names.dmg}\` 与 \`${names.zip}\` 已就绪。`);

      const changedAgain = await finalizeRelease({
        tag: TAG,
        token: "tok",
        pause: async () => undefined,
        request: async (url, init) => {
          const served = maybeServeAsset(String(url), init?.method ?? "GET", assets);
          if (served) return served;
          return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
        },
      });
      expect(changedAgain).toBe(false);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses publishing onto a draft release", async () => {
    const { dir } = makeTempAssets(TAG);
    try {
      await expect(
        publish({
          tag: TAG,
          token: "tok",
          directory: dir,
          request: async () =>
            jsonResponse({ id: 7, tag_name: TAG, draft: true, body: "", assets: [] }),
        }),
      ).rejects.toThrow("draft=true");
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient 502 in watchPrivate, re-queues offline on failure, and isolates by requestId", async () => {
    let releaseGets = 0;
    let redispatches = 0;
    const result = await watchPrivate({
      tag: TAG,
      token: "pub",
      builderRepo: "NipcatStudio/orca-mac-runner",
      builderToken: "priv",
      commitSha: "b".repeat(40),
      requestId: "req-42",
      pollMs: 1,
      pause: async () => undefined,
      request: async (url, init) => {
        const u = String(url);
        if (u.includes(`/releases/tags/${TAG}`)) {
          releaseGets += 1;
          if (releaseGets === 1) {
            return jsonResponse({ message: "bad gateway" }, 502);
          }
          return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: "", assets: [] });
        }
        if (u.includes("/actions/workflows/build-t3code-macos.yml/runs")) {
          return jsonResponse({
            workflow_runs: [
              {
                id: 98,
                display_title: `Private T3 Code macOS Build ${TAG} #old`,
                status: "completed",
                conclusion: "success",
                created_at: FIXED_NOW_ISO,
              },
              {
                id: 99,
                display_title: `Private T3 Code macOS Build ${TAG} #req-42`,
                status: "completed",
                conclusion: "failure",
                created_at: FIXED_NOW_ISO,
              },
            ],
          });
        }
        if (u.includes("/actions/runners")) {
          return jsonResponse({
            total_count: 1,
            runners: [
              {
                name: "mac-air",
                status: "offline",
                busy: false,
                labels: [{ name: "self-hosted" }, { name: "macOS" }, { name: "ARM64" }],
              },
            ],
          });
        }
        if (init?.method === "POST" && u.endsWith("/dispatches")) {
          redispatches += 1;
          return jsonResponse(undefined, 204);
        }
        throw new Error(`Unexpected request: ${u}`);
      },
    });
    expect(releaseGets).toBe(2);
    expect(result).toEqual({
      fallbackCloud: true,
      reason: "private_failed:failure",
      redispatched: true,
    });
    expect(redispatches).toBe(1);
  });

  it("reconciles dropped cloud queue jobs even when a historical private run succeeded", async () => {
    let dispatched = 0;
    const summary = await reconcile({
      tag: TAG,
      token: "pub",
      builderRepo: "NipcatStudio/orca-mac-runner",
      builderToken: "priv",
      skip: false,
      route: "race",
      result: "cancelled",
      attempt: 1,
      requestId: "req-1",
      runId: "10",
      runAttempt: "1",
      pause: async () => undefined,
      request: async (url, init) => {
        const u = String(url);
        if (u.includes(`/releases/tags/${TAG}`)) {
          return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: "", assets: [] });
        }
        if (u.endsWith("/attempts/1/jobs")) {
          return jsonResponse({
            jobs: [
              {
                name: "build-macos",
                conclusion: "cancelled",
                runner_name: null,
                steps: [],
                created_at: "2026-12-30T00:00:00Z",
                completed_at: "2026-12-30T00:20:00Z",
              },
            ],
          });
        }
        if (u.endsWith("/actions/runs/10")) {
          return jsonResponse({ status: "in_progress", conclusion: null });
        }
        if (u.includes("/build-t3code-macos.yml/runs")) {
          return jsonResponse({
            workflow_runs: [
              {
                id: 55,
                display_title: `Private T3 Code macOS Build ${TAG} #req-1`,
                status: "completed",
                conclusion: "success",
                created_at: "2025-12-30T00:00:00Z",
              },
            ],
          });
        }
        if (init?.method === "POST" && u.includes("/nipcat-macos-backfill.yml/dispatches")) {
          dispatched += 1;
          return jsonResponse(undefined, 204);
        }
        throw new Error(`Unexpected request: ${u}`);
      },
    });
    expect(dispatched).toBe(1);
    expect(summary).toContain("第 2 轮");
  });

  it("updates download marker block, appends missing block for legacy notes, and builds deterministic SHA256SUMS", () => {
    const names = macAssetNames(TAG);
    const updated = updateDownloadBlock(
      "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->",
      [names.winExe, ...names.all],
      TAG,
    );
    expect(updated).toContain("已就绪");
    const legacy = updateDownloadBlock("Legacy release notes", [names.winExe, ...names.all], TAG);
    expect(legacy).toContain("### 下载");
    expect(legacy).toContain("<!-- nipcat-downloads:start -->");
    expect(updateDownloadBlock(legacy, [names.winExe, ...names.all], TAG)).toBe(legacy);
    const sums = buildSha256Sums([
      { name: "z.bin", size: 1, state: "uploaded", digest: sha("z") },
      { name: "a.bin", size: 1, state: "uploaded", digest: sha("a") },
      { name: "SHA256SUMS.txt", size: 1, state: "uploaded", digest: sha("s") },
    ]);
    expect(sums?.split("\n").filter(Boolean)).toEqual([
      `${sha("a").slice(7)}  a.bin`,
      `${sha("z").slice(7)}  z.bin`,
    ]);
  });

  it("refuses deleting newly completed winning assets during takeover (CAS protection)", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      let releaseGets = 0;
      const deleted: Array<number> = [];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";
      const staleTime = FIXED_STALE_ISO;
      const assets: Array<MockAsset> = [
        {
          id: 1,
          name: names.dmg,
          size: 99,
          state: "uploaded",
          digest: sha("stale-dmg"),
          updated_at: staleTime,
        },
      ];

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            releaseGets += 1;
            if (releaseGets === 2) {
              // Peer finishes all 5 assets with new IDs right before takeover deletion.
              assets.splice(
                0,
                assets.length,
                ...makeMockMacAssets(TAG, (name) => sha(`peer:${name}`), 200, FIXED_NOW_ISO),
              );
            }
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            deleted.push(Number(u.split("/").pop()));
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("SHA256SUMS.txt")) {
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            assets.push({
              id: 300,
              name: "SHA256SUMS.txt",
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: FIXED_NOW_ISO,
            });
            return jsonResponse({ id: 300 }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(false);
      expect(deleted).toEqual([]);
      expect(assets.find((a) => a.name === names.dmg)?.id).toBe(200);
      expect(assets.find((a) => a.name === names.dmg)?.digest).not.toBe(
        localDigests.get(names.dmg),
      );
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses uploading hybrid latest-mac.yml when a foreign binary replaces one file mid-publish", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      const uploaded: Array<string> = [];
      let swapped = false;
      let nextId = 10;
      const staleTime = FIXED_STALE_ISO;
      const assets: Array<MockAsset> = [];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            if (!swapped && assets.filter((a) => names.nonManifest.includes(a.name)).length === 4) {
              swapped = true;
              const dmg = assets.find((a) => a.name === names.dmg)!;
              dmg.id = 999;
              dmg.digest = sha("foreign-dmg");
              dmg.updated_at = staleTime;
            }
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            uploaded.push(name);
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: staleTime,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      // Cycle 1 stopped before uploading latest-mac.yml; Cycle 2 cleared foreign set and uploaded coherently.
      expect(uploaded.filter((name) => name === "latest-mac.yml")).toHaveLength(1);
      expect(assets.find((a) => a.name === names.dmg)?.digest).toBe(localDigests.get(names.dmg));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers from 0-byte starter SHA256SUMS.txt and concurrent Windows exe swap during finalizeRelease", async () => {
    const names = macAssetNames(TAG);
    let swappedWin = false;
    let postedSumsCount = 0;
    let lastPostedSums = "";
    let nextId = 50;
    let releaseBody = [
      "<!-- nipcat-downloads:start -->",
      `- **Windows x64**：\`${names.winExe}\` 已就绪。`,
      "- **macOS (Apple Silicon)**：构建补齐中。",
      "<!-- nipcat-downloads:end -->",
    ].join("\n");
    const assets: Array<MockAsset> = [
      {
        id: 1,
        name: names.winExe,
        size: 100,
        state: "uploaded",
        digest: sha("win-v1"),
        updated_at: FIXED_NOW_ISO,
      },
      ...makeMockMacAssets(TAG, (name) => sha(`mac:${name}`), 10, FIXED_NOW_ISO),
      {
        id: 20,
        name: "SHA256SUMS.txt",
        size: 0,
        state: "starter",
        digest: null,
        updated_at: FIXED_NOW_ISO,
      },
    ];
    const deleted: Array<number> = [];

    const changed = await finalizeRelease({
      tag: TAG,
      token: "tok",
      pause: async () => undefined,
      request: async (url, init) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const served = maybeServeAsset(u, method, assets);
        if (served) return served;
        if (method === "GET") {
          return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
        }
        if (method === "DELETE" && u.includes("/releases/assets/")) {
          const id = Number(u.split("/").pop());
          const idx = assets.findIndex((a) => a.id === id);
          if (idx >= 0) {
            deleted.push(id);
            assets.splice(idx, 1);
          }
          return jsonResponse(undefined, 204);
        }
        if (method === "POST" && u.includes("SHA256SUMS.txt")) {
          if (assets.some((a) => a.name === "SHA256SUMS.txt")) {
            return jsonResponse({ errors: [{ code: "already_exists" }] }, 422);
          }
          postedSumsCount += 1;
          const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
          lastPostedSums = buf.toString("utf8");
          assets.push({
            id: ++nextId,
            name: "SHA256SUMS.txt",
            size: buf.length,
            state: "uploaded",
            digest: sha(buf),
            updated_at: FIXED_NOW_ISO,
          });
          if (!swappedWin) {
            swappedWin = true;
            const win = assets.find((a) => a.name === names.winExe)!;
            win.digest = sha("win-v2");
          }
          return jsonResponse({ id: nextId }, 201);
        }
        if (method === "PATCH") {
          releaseBody = JSON.parse(String(init?.body)).body;
          return jsonResponse({ id: 7 });
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      },
    });

    expect(changed).toBe(true);
    expect(deleted).toContain(20);
    expect(postedSumsCount).toBe(2);
    expect(lastPostedSums).toContain(sha("win-v2").slice(7));
    expect(releaseBody).toContain(`\`${names.dmg}\` 与 \`${names.zip}\` 已就绪。`);
  });

  it("does not delete a fresh active 0-byte starter at 90s and yields cleanly when peer completes at 180s", async () => {
    const { names, dir } = makeTempAssets(TAG);
    try {
      const startMs = FIXED_NOW_MS;
      let clockMs = startMs;
      const deleted: Array<number> = [];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";
      const assets: Array<MockAsset> = [
        {
          id: 1,
          name: names.dmg,
          size: 0,
          state: "starter",
          digest: null,
          updated_at: FIXED_NOW_ISO,
        },
      ];

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        now: () => clockMs,
        pause: async (ms) => {
          clockMs += ms;
          if (clockMs - startMs === 180_000) {
            assets.splice(
              0,
              assets.length,
              ...makeMockMacAssets(
                TAG,
                (name) => sha(`peer:${name}`),
                100,
                isoFromOffsetMs(0, clockMs - startMs),
              ),
            );
          }
        },
        waitMs: 15_000,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET") {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE") {
            deleted.push(Number(u.split("/").pop()));
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("SHA256SUMS.txt")) {
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            assets.push({
              id: 200,
              name: "SHA256SUMS.txt",
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: isoFromOffsetMs(0, clockMs - startMs),
            });
            return jsonResponse({ id: 200 }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(false);
      expect(deleted).toEqual([]);
      expect(clockMs - startMs).toBe(180_000);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("re-enters publish cycle on HTTP 422 already_exists conflict and converges cleanly", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      let conflictInjected = false;
      let nextId = 30;
      const staleTime = FIXED_STALE_ISO;
      const assets: Array<MockAsset> = [];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET") {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            if (name === names.dmg && !conflictInjected) {
              conflictInjected = true;
              assets.push({
                id: 19,
                name: names.dmg,
                size: 50,
                state: "uploaded",
                digest: sha("stale-race-dmg"),
                updated_at: staleTime,
              });
              return jsonResponse({ errors: [{ code: "already_exists" }] }, 422);
            }
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: staleTime,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      expect(conflictInjected).toBe(true);
      expect(assets.find((a) => a.name === names.dmg)?.digest).toBe(localDigests.get(names.dmg));
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries GET when response.json() fails mid-body", async () => {
    const names = macAssetNames(TAG);
    let gets = 0;
    const assets = makeMockMacAssets(TAG, (name) => sha(`mac:${name}`), 1, FIXED_NOW_ISO);
    const expectedSums = buildSha256Sums(assets)!;
    assets.push({
      id: 99,
      name: "SHA256SUMS.txt",
      size: expectedSums.length,
      state: "uploaded",
      digest: sha(expectedSums),
      updated_at: FIXED_NOW_ISO,
    });
    const body = updateDownloadBlock(
      "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->",
      names.all,
      TAG,
    );

    const changed = await finalizeRelease({
      tag: TAG,
      token: "tok",
      pause: async () => undefined,
      request: async (url, init) => {
        const served = maybeServeAsset(String(url), init?.method ?? "GET", assets);
        if (served) return served;
        gets += 1;
        if (gets === 1) {
          return new Response("{truncated", {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return jsonResponse({ id: 7, tag_name: TAG, draft: false, body, assets });
      },
    });

    expect(gets).toBe(2);
    expect(changed).toBe(false);
  });

  it("recovers when a foreign ZIP replaces our file between final check and finalizeReleaseSnapshot", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      const uploaded: Array<string> = [];
      const deleted: Array<string> = [];
      let swapped = false;
      let latestUploadCount = 0;
      let getsAfterLatest = 0;
      let nextId = 10;
      const staleTime = FIXED_STALE_ISO;
      const assets: Array<MockAsset> = [];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            if (latestUploadCount === 1 && !swapped) {
              getsAfterLatest += 1;
              // GET #1 = right after POST latest-mac.yml, GET #2 = final check (all 5 match),
              // GET #3 = first GET inside finalizeReleaseSnapshot (swap ZIP to foreign build).
              if (getsAfterLatest === 3) {
                swapped = true;
                const zip = assets.find((a) => a.name === names.zip)!;
                zip.id = 999;
                zip.digest = sha("foreign-zip");
                zip.updated_at = staleTime;
              }
            }
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              deleted.push(assets[idx]!.name);
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            uploaded.push(name);
            if (name === "latest-mac.yml") {
              latestUploadCount += 1;
            }
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: staleTime,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      expect(swapped).toBe(true);
      expect(deleted).toContain("latest-mac.yml");
      expect(uploaded.filter((name) => name === "latest-mac.yml")).toHaveLength(2);
      expect(assets.find((a) => a.name === names.zip)?.digest).toBe(localDigests.get(names.zip));
      for (const name of names.all) {
        expect(assets.find((a) => a.name === name)?.digest).toBe(localDigests.get(name));
      }
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("recovers instead of returning true when ZIP is deleted between final check and finalizeReleaseSnapshot", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      const deleted: Array<string> = [];
      let removed = false;
      let latestUploadCount = 0;
      let getsAfterLatest = 0;
      let nextId = 10;
      let lastSums = "";
      const staleTime = FIXED_STALE_ISO;
      const assets: Array<MockAsset> = [];
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            if (latestUploadCount === 1 && !removed) {
              getsAfterLatest += 1;
              if (getsAfterLatest === 3) {
                removed = true;
                const zipIdx = assets.findIndex((a) => a.name === names.zip);
                if (zipIdx >= 0) {
                  assets.splice(zipIdx, 1);
                }
              }
            }
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              deleted.push(assets[idx]!.name);
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            if (name === "latest-mac.yml") {
              latestUploadCount += 1;
            }
            if (name === "SHA256SUMS.txt") {
              lastSums = buf.toString("utf8");
            }
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: staleTime,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      expect(removed).toBe(true);
      expect(deleted).toContain("latest-mac.yml");
      expect(latestUploadCount).toBe(2);
      for (const name of names.all) {
        expect(assets.find((a) => a.name === name)?.digest).toBe(localDigests.get(name));
      }
      expect(lastSums).toContain(names.zip);
      expect(lastSums).toContain(localDigests.get(names.zip)!.slice(7));
      expect(releaseBody).toContain(`\`${names.dmg}\` 与 \`${names.zip}\` 已就绪。`);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("throws instead of succeeding when digest wait exhausts after concurrent Windows exe swap", async () => {
    const names = macAssetNames(TAG);
    let nextId = 50;
    const assets: Array<MockAsset> = [
      {
        id: 1,
        name: names.winExe,
        size: 100,
        state: "uploaded",
        digest: sha("win-v1"),
        updated_at: FIXED_NOW_ISO,
      },
      ...makeMockMacAssets(TAG, (name) => sha(`mac:${name}`), 10, FIXED_NOW_ISO),
    ];
    let releaseBody = [
      "<!-- nipcat-downloads:start -->",
      `- **Windows x64**：\`${names.winExe}\` 已就绪。`,
      `- **macOS (Apple Silicon)**：\`${names.dmg}\` 与 \`${names.zip}\` 已就绪。`,
      "<!-- nipcat-downloads:end -->",
    ].join("\n");

    await expect(
      finalizeRelease({
        tag: TAG,
        token: "tok",
        pause: async () => undefined,
        digestRetries: 2,
        digestRetryMs: 1,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET") {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "POST" && u.includes("SHA256SUMS.txt")) {
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            assets.push({
              id: ++nextId,
              name: "SHA256SUMS.txt",
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: FIXED_NOW_ISO,
            });
            // Concurrent Windows exe replacement arrives with digest still null.
            const win = assets.find((a) => a.name === names.winExe)!;
            win.digest = null;
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      }),
    ).rejects.toThrow("GitHub has not populated sha256 digests");
  });

  it("refuses yielding on AAAAB when reused binaries match A and peer replaces latest-mac.yml with B", async () => {
    const { names, dir, localDigests } = makeTempAssets(TAG);
    try {
      const deleted: Array<string> = [];
      let swappedManifest = false;
      let latestUploadCount = 0;
      let getsAfterLatest = 0;
      let nextId = 50;
      const staleTime = FIXED_STALE_ISO;
      const assets: Array<MockAsset> = names.nonManifest.map((name, idx) => ({
        id: idx + 1,
        name,
        size: 12,
        state: "uploaded",
        digest: localDigests.get(name)!,
        updated_at: staleTime,
      }));
      let releaseBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            if (latestUploadCount === 1 && !swappedManifest) {
              getsAfterLatest += 1;
              if (getsAfterLatest === 3) {
                swappedManifest = true;
                const manifest = assets.find((a) => a.name === "latest-mac.yml")!;
                const foreignBody = makeStampedManifest(TAG, (name) => sha(`foreign-B:${name}`));
                manifest.id = 999;
                manifest.body = foreignBody;
                manifest.digest = sha(foreignBody);
                manifest.updated_at = staleTime;
              }
            }
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = assets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              deleted.push(assets[idx]!.name);
              assets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("/releases/7/assets?name=")) {
            const name = decodeURIComponent(u.split("name=")[1]!);
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            if (name === "latest-mac.yml") {
              latestUploadCount += 1;
            }
            assets.push({
              id: ++nextId,
              name,
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: staleTime,
              body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
            });
            return jsonResponse({ id: nextId }, 201);
          }
          if (method === "PATCH") {
            releaseBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(true);
      expect(swappedManifest).toBe(true);
      expect(deleted).toContain("latest-mac.yml");
      expect(latestUploadCount).toBe(2);
      for (const name of names.all) {
        expect(assets.find((a) => a.name === name)?.digest).toBe(localDigests.get(name));
      }
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("closes anonymous checkReleaseReady and requireMacReady finalization loop", async () => {
    const names = macAssetNames(TAG);
    const validAssets = makeMockMacAssets(TAG, (name) => sha(`mac:${name}`), 1, FIXED_NOW_ISO);
    const missingDigestAssets = validAssets.map((asset, idx) =>
      idx === 0 ? { ...asset, digest: null } : asset,
    );

    expect(
      await checkReleaseReady({
        tag: TAG,
        isCheck: true,
        pause: async () => undefined,
        digestRetries: 1,
        digestRetryMs: 1,
        request: async (url, init) => {
          const served = maybeServeAsset(String(url), init?.method ?? "GET", missingDigestAssets);
          if (served) return served;
          return jsonResponse({
            id: 7,
            tag_name: TAG,
            draft: false,
            body: "",
            assets: missingDigestAssets,
          });
        },
      }),
    ).toBe(false);

    expect(
      await checkReleaseReady({
        tag: TAG,
        isCheck: true,
        pause: async () => undefined,
        request: async (url, init) => {
          const served = maybeServeAsset(String(url), init?.method ?? "GET", validAssets);
          if (served) return served;
          return jsonResponse({
            id: 7,
            tag_name: TAG,
            draft: false,
            body: "",
            assets: validAssets,
          });
        },
      }),
    ).toBe(true);

    // If a Mac file disappears before --finalize-mac runs, requireMacReady must fail loudly.
    const partialAssets = validAssets.filter((a) => a.name !== names.zip);
    let partialBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";
    await expect(
      finalizeRelease({
        tag: TAG,
        token: "tok",
        requireMacReady: true,
        pause: async () => undefined,
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, partialAssets);
          if (served) return served;
          if (method === "GET") {
            return jsonResponse({
              id: 7,
              tag_name: TAG,
              draft: false,
              body: partialBody,
              assets: partialAssets,
            });
          }
          if (method === "DELETE" && u.includes("/releases/assets/")) {
            const id = Number(u.split("/").pop());
            const idx = partialAssets.findIndex((a) => a.id === id);
            if (idx >= 0) {
              partialAssets.splice(idx, 1);
            }
            return jsonResponse(undefined, 204);
          }
          if (method === "POST" && u.includes("SHA256SUMS.txt")) {
            const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
            partialAssets.push({
              id: 99,
              name: "SHA256SUMS.txt",
              size: buf.length,
              state: "uploaded",
              digest: sha(buf),
              updated_at: FIXED_NOW_ISO,
            });
            return jsonResponse({ id: 99 }, 201);
          }
          if (method === "PATCH") {
            partialBody = JSON.parse(String(init?.body)).body;
            return jsonResponse({ id: 7 });
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      }),
    ).rejects.toThrow(`macOS assets for ${TAG} are not ready`);

    let fullBody = "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->";
    const fullAssets = [...validAssets];
    const finalized = await finalizeRelease({
      tag: TAG,
      token: "tok",
      requireMacReady: true,
      pause: async () => undefined,
      request: async (url, init) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const served = maybeServeAsset(u, method, fullAssets);
        if (served) return served;
        if (method === "GET") {
          return jsonResponse({
            id: 7,
            tag_name: TAG,
            draft: false,
            body: fullBody,
            assets: fullAssets,
          });
        }
        if (method === "POST" && u.includes("SHA256SUMS.txt")) {
          const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
          fullAssets.push({
            id: 99,
            name: "SHA256SUMS.txt",
            size: buf.length,
            state: "uploaded",
            digest: sha(buf),
            updated_at: FIXED_NOW_ISO,
          });
          return jsonResponse({ id: 99 }, 201);
        }
        if (method === "PATCH") {
          fullBody = JSON.parse(String(init?.body)).body;
          return jsonResponse({ id: 7 });
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      },
    });
    expect(finalized).toBe(true);
  });

  it("rejects fresh AAAAB mixed release across all readiness checks and recovers after publisher crash", async () => {
    const { names, dir: dirC, localDigests: digestsC } = makeTempAssets(TAG, "build-c");
    try {
      const startIso = "2026-12-30T01:00:00.000Z";
      const startMs = Date.parse(startIso);
      let clockMs = startMs;
      let nextId = 300;
      const manifestB = makeStampedManifest(TAG, (name) => sha(`build-b:${name}`));
      const assets: Array<MockAsset> = [
        ...names.nonManifest.map((name, idx) => ({
          id: 1 + idx,
          name,
          size: 12,
          state: "uploaded",
          digest: sha(`build-a:${name}`),
          updated_at: startIso,
        })),
        {
          id: 5,
          name: "latest-mac.yml",
          size: manifestB.length,
          state: "uploaded",
          digest: sha(manifestB),
          updated_at: startIso,
          body: manifestB,
        },
      ];
      // Even if a pre-existing SHA256SUMS.txt and notes claim ready, AAAAB must fail every check.
      const mixedSums = buildSha256Sums(assets)!;
      assets.push({
        id: 6,
        name: "SHA256SUMS.txt",
        size: mixedSums.length,
        state: "uploaded",
        digest: sha(mixedSums),
        updated_at: startIso,
      });
      let releaseBody = updateDownloadBlock(
        "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->",
        names.all,
        TAG,
      );

      const mockRequest = async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const served = maybeServeAsset(u, method, assets);
        if (served) return served;
        if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
          return jsonResponse({ id: 7, tag_name: TAG, draft: false, body: releaseBody, assets });
        }
        if (method === "DELETE" && u.includes("/releases/assets/")) {
          const id = Number(u.split("/").pop());
          const idx = assets.findIndex((a) => a.id === id);
          if (idx >= 0) {
            assets.splice(idx, 1);
          }
          return jsonResponse(undefined, 204);
        }
        if (method === "POST" && u.includes("/releases/7/assets?name=")) {
          const name = decodeURIComponent(u.split("name=")[1]!);
          const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
          assets.push({
            id: ++nextId,
            name,
            size: buf.length,
            state: "uploaded",
            digest: sha(buf),
            updated_at: isoFromOffsetMs(1, clockMs - startMs),
            body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
          });
          return jsonResponse({ id: nextId }, 201);
        }
        if (method === "PATCH") {
          releaseBody = JSON.parse(String(init?.body)).body;
          return jsonResponse({ id: 7 });
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      };

      const checkState = await readRelease(
        Object.assign(
          async (p: string) => {
            const res = await mockRequest(`https://api.github.com/repos/NipcatStudio/t3code/${p}`);
            return res.json();
          },
          {
            assetText: async (asset: MockAsset) =>
              (
                await maybeServeAsset(
                  `https://api.github.com/repos/NipcatStudio/t3code/releases/assets/${asset.id}`,
                  "GET",
                  assets,
                )!
              ).text(),
          },
        ),
        TAG,
      );
      expect(checkState.assetsReady).toBe(false);
      expect(checkState.sumsReady).toBe(false);
      expect(checkState.notesReady).toBe(false);
      expect(checkState.ready).toBe(false);

      expect(
        await checkReleaseReady({
          tag: TAG,
          isCheck: true,
          pause: async () => undefined,
          request: mockRequest,
        }),
      ).toBe(false);

      expect(
        await checkReleaseReady({
          tag: TAG,
          token: "tok",
          pause: async () => undefined,
          request: mockRequest,
        }),
      ).toBe(false);

      const finalizeAssets = assets.map((asset) => ({ ...asset }));
      let finalizeBody = releaseBody;
      const finalizeMockRequest = async (url: string | URL | Request, init?: RequestInit) => {
        const u = String(url);
        const method = init?.method ?? "GET";
        const served = maybeServeAsset(u, method, finalizeAssets);
        if (served) return served;
        if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
          return jsonResponse({
            id: 7,
            tag_name: TAG,
            draft: false,
            body: finalizeBody,
            assets: finalizeAssets,
          });
        }
        if (method === "DELETE" && u.includes("/releases/assets/")) {
          const id = Number(u.split("/").pop());
          const idx = finalizeAssets.findIndex((a) => a.id === id);
          if (idx >= 0) {
            finalizeAssets.splice(idx, 1);
          }
          return jsonResponse(undefined, 204);
        }
        if (method === "POST" && u.includes("/releases/7/assets?name=")) {
          const name = decodeURIComponent(u.split("name=")[1]!);
          const buf = Buffer.from(await (init!.body as Blob).arrayBuffer());
          finalizeAssets.push({
            id: ++nextId,
            name,
            size: buf.length,
            state: "uploaded",
            digest: sha(buf),
            updated_at: isoFromOffsetMs(1, clockMs - startMs),
            body: name === "latest-mac.yml" ? buf.toString("utf8") : undefined,
          });
          return jsonResponse({ id: nextId }, 201);
        }
        if (method === "PATCH") {
          finalizeBody = JSON.parse(String(init?.body)).body;
          return jsonResponse({ id: 7 });
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      };

      await expect(
        finalizeRelease({
          tag: TAG,
          token: "tok",
          requireMacReady: true,
          pause: async () => undefined,
          request: finalizeMockRequest,
        }),
      ).rejects.toThrow(`macOS assets for ${TAG} are not ready`);

      // Simulate original publisher A having crashed; independent Build C takes over AAAAB directly and publishes CCCCC.
      expect(assets.some((a) => a.name === "latest-mac.yml" && a.id === 5)).toBe(true);
      const publishedC = await publish({
        tag: TAG,
        token: "tok",
        directory: dirC,
        now: () => clockMs,
        pause: async (ms) => {
          clockMs += ms;
        },
        waitMs: 15_000,
        request: mockRequest,
      });
      expect(publishedC).toBe(true);
      for (const name of names.all) {
        expect(assets.find((a) => a.name === name)?.digest).toBe(digestsC.get(name));
      }
      expect(
        await checkReleaseReady({
          tag: TAG,
          isCheck: true,
          pause: async () => undefined,
          request: mockRequest,
        }),
      ).toBe(true);
      expect(
        await checkReleaseReady({
          tag: TAG,
          token: "tok",
          pause: async () => undefined,
          request: mockRequest,
        }),
      ).toBe(true);
      expect(
        await finalizeRelease({
          tag: TAG,
          token: "tok",
          requireMacReady: true,
          pause: async () => undefined,
          request: mockRequest,
        }),
      ).toBe(false);
    } finally {
      NodeFS.rmSync(dirC, { recursive: true, force: true });
    }
  });

  it("refuses stamping or publishing mismatched local latest-mac.yml sha512/size", async () => {
    const { names, dir: dirC } = makeTempAssets(TAG, "build-c");
    const { dir: dirB } = makeTempAssets(TAG, "build-b");
    try {
      NodeFS.copyFileSync(
        NodePath.join(dirB, "latest-mac.yml"),
        NodePath.join(dirC, "latest-mac.yml"),
      );
      await expect(stampDirectoryLatestMac({ tag: TAG, directory: dirC })).rejects.toThrow(
        "digest/size mismatch",
      );
      let writes = 0;
      await expect(
        publish({
          tag: TAG,
          token: "tok",
          directory: dirC,
          request: async () => {
            writes += 1;
            throw new Error("should not call network");
          },
        }),
      ).rejects.toThrow(`digest/size mismatch for ${names.zip}`);
      expect(writes).toBe(0);
    } finally {
      NodeFS.rmSync(dirC, { recursive: true, force: true });
      NodeFS.rmSync(dirB, { recursive: true, force: true });
    }
  });

  it("immediately yields to a complete remote winner whose manifest differs only by releaseDate", async () => {
    const { names, dir, localDigests, localMeta } = makeTempAssets(
      TAG,
      "same-build",
      "2026-12-30T00:00:00.000Z",
    );
    try {
      const deleted: Array<number> = [];
      let pauseCalls = 0;
      const assets = makeMockMacAssets(TAG, (name) => localDigests.get(name)!, 1, FIXED_NOW_ISO, {
        metaFor: (name) => localMeta.get(name)!,
        releaseDate: "2026-12-30T00:05:00.000Z",
      });
      const sums = buildSha256Sums(assets)!;
      assets.push({
        id: 99,
        name: "SHA256SUMS.txt",
        size: sums.length,
        state: "uploaded",
        digest: sha(sums),
        updated_at: FIXED_NOW_ISO,
      });
      const body = updateDownloadBlock(
        "<!-- nipcat-downloads:start -->\nold\n<!-- nipcat-downloads:end -->",
        names.all,
        TAG,
      );

      const published = await publish({
        tag: TAG,
        token: "tok",
        directory: dir,
        pause: async () => {
          pauseCalls += 1;
        },
        request: async (url, init) => {
          const u = String(url);
          const method = init?.method ?? "GET";
          const served = maybeServeAsset(u, method, assets);
          if (served) return served;
          if (method === "GET" && u.endsWith(`/releases/tags/${TAG}`)) {
            return jsonResponse({ id: 7, tag_name: TAG, draft: false, body, assets });
          }
          if (method === "DELETE") {
            deleted.push(Number(u.split("/").pop()));
            return jsonResponse(undefined, 204);
          }
          throw new Error(`Unexpected request: ${method} ${u}`);
        },
      });

      expect(published).toBe(false);
      expect(deleted).toEqual([]);
      expect(pauseCalls).toBe(0);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects extra files entries regardless of YAML field order before stamping or network calls", async () => {
    const { names, dir, localMeta } = makeTempAssets(TAG, "extra-entry");
    try {
      const zipMeta = localMeta.get(names.zip)!;
      const dmgMeta = localMeta.get(names.dmg)!;
      const poisonedManifest = [
        `version: ${TAG.slice(1)}`,
        "files:",
        "  - sha512: stale512==",
        "    size: 99",
        "    url: stale.zip",
        `  - url: ${names.zip}`,
        `    sha512: ${zipMeta.sha512}`,
        `    size: ${zipMeta.size}`,
        `  - url: ${names.dmg}`,
        `    sha512: ${dmgMeta.sha512}`,
        `    size: ${dmgMeta.size}`,
        `path: ${names.zip}`,
        `sha512: ${zipMeta.sha512}`,
        "releaseDate: '2026-12-30T00:00:00.000Z'",
        "",
      ].join("\n");
      NodeFS.writeFileSync(NodePath.join(dir, "latest-mac.yml"), poisonedManifest, "utf8");

      await expect(stampDirectoryLatestMac({ tag: TAG, directory: dir })).rejects.toThrow(
        "unexpected file entry: stale.zip",
      );
      let requests = 0;
      await expect(
        publish({
          tag: TAG,
          token: "tok",
          directory: dir,
          request: async () => {
            requests += 1;
            throw new Error("should not call network");
          },
        }),
      ).rejects.toThrow("unexpected file entry: stale.zip");
      expect(requests).toBe(0);
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects mismatched YAML indentation or missing colon space in latest-mac.yml with zero network calls", async () => {
    const { names, dir, localMeta } = makeTempAssets(TAG, "bad-indent");
    try {
      const zipMeta = localMeta.get(names.zip)!;
      const dmgMeta = localMeta.get(names.dmg)!;
      for (const badSizeLine of [`      size:${zipMeta.size}`, `      size: ${zipMeta.size}`]) {
        const badManifest = [
          `version: ${TAG.slice(1)}`,
          "files:",
          `  - sha512: ${zipMeta.sha512}`,
          `    url: ${names.zip}`,
          badSizeLine,
          `  - url: ${names.dmg}`,
          `    sha512: ${dmgMeta.sha512}`,
          `    size: ${dmgMeta.size}`,
          `path: ${names.zip}`,
          `sha512: ${zipMeta.sha512}`,
          "releaseDate: '2026-12-30T00:00:00.000Z'",
          "",
        ].join("\n");
        NodeFS.writeFileSync(NodePath.join(dir, "latest-mac.yml"), badManifest, "utf8");

        await expect(stampDirectoryLatestMac({ tag: TAG, directory: dir })).rejects.toThrow(
          /Malformed field|Inconsistent field indentation/,
        );
        let requests = 0;
        await expect(
          publish({
            tag: TAG,
            token: "tok",
            directory: dir,
            request: async () => {
              requests += 1;
              throw new Error("should not call network");
            },
          }),
        ).rejects.toThrow(/Malformed field|Inconsistent field indentation/);
        expect(requests).toBe(0);
      }

      for (const badManifest of [
        [
          `version: ${TAG.slice(1)}`,
          "files:",
          `  - url: ${names.zip}`,
          `    sha512: ${zipMeta.sha512}`,
          `    size:\u00a0${zipMeta.size}`,
          `  - url: ${names.dmg}`,
          `    sha512: ${dmgMeta.sha512}`,
          `    size: ${dmgMeta.size}`,
          "",
        ].join("\n"),
        [
          `version: ${TAG.slice(1)}`,
          "files:",
          `  - url: ${names.zip}`,
          `    sha512: ${zipMeta.sha512}`,
          `    size: \u00a0${zipMeta.size}`,
          `  - url: ${names.dmg}`,
          `    sha512: ${dmgMeta.sha512}`,
          `    size: ${dmgMeta.size}`,
          "",
        ].join("\n"),
        [
          `version: ${TAG.slice(1)}`,
          "files:",
          `  - url: ${names.zip}\u00a0`,
          `    sha512: ${zipMeta.sha512}`,
          `    size: ${zipMeta.size}`,
          `  - url: ${names.dmg}`,
          `    sha512: ${dmgMeta.sha512}`,
          `    size: ${dmgMeta.size}`,
          "",
        ].join("\n"),
      ]) {
        NodeFS.writeFileSync(NodePath.join(dir, "latest-mac.yml"), badManifest, "utf8");
        await expect(stampDirectoryLatestMac({ tag: TAG, directory: dir })).rejects.toThrow(
          "Unsupported Unicode whitespace",
        );
        let requests = 0;
        await expect(
          publish({
            tag: TAG,
            token: "tok",
            directory: dir,
            request: async () => {
              requests += 1;
              throw new Error("should not call network");
            },
          }),
        ).rejects.toThrow("Unsupported Unicode whitespace");
        expect(requests).toBe(0);
      }
    } finally {
      NodeFS.rmSync(dir, { recursive: true, force: true });
    }
  });
});
