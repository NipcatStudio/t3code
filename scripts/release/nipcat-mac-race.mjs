import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import {
  dispatchPrivateBuild,
  isValidBuilderRepo,
  probeBuilderRunners,
} from "./nipcat-mac-runner-route.mjs";

const { createHash } = NodeCrypto;
const {
  appendFileSync,
  createReadStream,
  lstatSync,
  openAsBlob,
  readdirSync,
  readFileSync,
  writeFileSync,
} = NodeFS;
const { join } = NodePath;
const { setTimeout: sleep } = NodeTimersPromises;
const { pathToFileURL } = NodeURL;

const PUBLIC_REPO = "NipcatStudio/t3code";
const BACKFILL_WORKFLOW = "nipcat-macos-backfill.yml";
const PRIVATE_WORKFLOW = "build-t3code-macos.yml";
const ACTIVE_STATUSES = ["queued", "waiting", "pending", "requested", "in_progress"];
const RETRYABLE_HTTP = new Set([429, 500, 502, 503, 504]);
const DOWNLOADS_START = "<!-- nipcat-downloads:start -->";
const DOWNLOADS_END = "<!-- nipcat-downloads:end -->";
const DOWNLOADS_BLOCK = /<!-- nipcat-downloads:start -->[\s\S]*?<!-- nipcat-downloads:end -->/;
const SHA256SUMS_NAME = "SHA256SUMS.txt";
const LATEST_MAC_NAME = "latest-mac.yml";
const MAC_SET_HASH_KEY = "nipcatMacSetSha256";
const MAC_SET_HASH_LINE = /^nipcatMacSetSha256:\s*'?([a-f0-9]{64})'?\s*$/im;

const notice = (message) => console.log(`::notice::${message}`);

export function macAssetNames(tag) {
  if (!/^v\d+\.\d+\.\d+-nipcat\.\d+$/.test(tag ?? "")) {
    throw new Error(`Expected versioned Nipcat release tag, got: ${tag}`);
  }
  const version = tag.slice(1);
  const nonManifest = [
    `T3-Code-${version}-arm64.dmg`,
    `T3-Code-${version}-arm64.zip`,
    `T3-Code-${version}-arm64.dmg.blockmap`,
    `T3-Code-${version}-arm64.zip.blockmap`,
  ];
  return {
    dmg: nonManifest[0],
    zip: nonManifest[1],
    dmgBlockmap: nonManifest[2],
    zipBlockmap: nonManifest[3],
    latestMac: LATEST_MAC_NAME,
    nonManifest,
    all: [...nonManifest, LATEST_MAC_NAME],
    winExe: `T3-Code-${version}-x64.exe`,
  };
}

export function updateDownloadBlock(body, files, tag) {
  const existing = body ?? "";
  const names = macAssetNames(tag);
  const hasWin = files.includes(names.winExe);
  const hasMac = names.all.every((name) => files.includes(name));
  const block = [
    DOWNLOADS_START,
    `- **Windows x64**：${hasWin ? `\`${names.winExe}\` 已就绪。` : "待补跑"}`,
    `- **macOS (Apple Silicon)**：${
      hasMac
        ? `\`${names.dmg}\` 与 \`${names.zip}\` 已就绪。`
        : "构建补齐中（DMG 与 ZIP 稍后自动回填）。"
    }`,
    DOWNLOADS_END,
  ].join("\n");
  const eol = existing.includes("\r\n") ? "\r\n" : "\n";
  const normalized = eol === "\r\n" ? block.replaceAll("\n", "\r\n") : block;
  if (!DOWNLOADS_BLOCK.test(existing)) {
    const trimmed = existing.trimEnd();
    return trimmed
      ? `${trimmed}${eol}${eol}### 下载${eol}${normalized}`
      : `### 下载${eol}${normalized}`;
  }
  return existing.replace(DOWNLOADS_BLOCK, normalized);
}

const isUploaded = (asset) => asset?.state === "uploaded" && asset.size > 0;
const hasValidDigest = (asset) =>
  typeof asset?.digest === "string" && /^sha256:[a-f0-9]{64}$/i.test(asset.digest);

export function buildSha256Sums(assets) {
  const entries = assets
    .filter((asset) => isUploaded(asset) && asset.name !== SHA256SUMS_NAME && hasValidDigest(asset))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
  if (!entries.length) {
    return null;
  }
  return entries.map((asset) => `${asset.digest.slice(7).toLowerCase()}  ${asset.name}\n`).join("");
}

function sha256Text(text) {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

async function hashAssetFile(filePath) {
  const hash256 = createHash("sha256");
  const hash512 = createHash("sha512");
  let size = 0;
  for await (const chunk of createReadStream(filePath)) {
    size += chunk.length;
    hash256.update(chunk);
    hash512.update(chunk);
  }
  return {
    size,
    sha256: `sha256:${hash256.digest("hex")}`,
    sha512: hash512.digest("base64"),
  };
}

function unquoteYamlScalar(raw) {
  const trimmed = String(raw ?? "").replace(/^[ \t]+|[ \t]+$/g, "");
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'");
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

/**
 * Validates that `latest-mac.yml` matches the expected version, zip/dmg filenames, sizes, and SHA-512 digests
 * before stamping `nipcatMacSetSha256` or uploading the manifest.
 */
export function validateLatestMacManifest(rawText, tag, metaByName) {
  const names = macAssetNames(tag);
  const expectedVersion = tag.slice(1);
  const lines = String(rawText ?? "").split(/\r?\n/);
  let version;
  let topPath;
  let topSha512;
  let sawFiles = false;
  let inFiles = false;
  let listDashIndent = null;
  let currentFieldIndent = null;
  let current;
  const entries = [];
  const assignField = (entry, key, rawVal) => {
    if (Object.hasOwn(entry, key)) {
      throw new Error(`Duplicate field '${key}' in ${LATEST_MAC_NAME} file entry.`);
    }
    if (key === "url" || key === "sha512") {
      entry[key] = unquoteYamlScalar(rawVal);
      return;
    }
    if (key === "size" || key === "blockMapSize") {
      const trimmed = rawVal.replace(/^[ \t]+|[ \t]+$/g, "");
      if (!/^\d+$/.test(trimmed)) {
        throw new Error(`Invalid numeric field '${key}' in ${LATEST_MAC_NAME} file entry.`);
      }
      entry[key] = Number(trimmed);
      return;
    }
    throw new Error(`Unsupported field '${key}' in ${LATEST_MAC_NAME} file entry.`);
  };
  const flush = () => {
    if (!current) {
      return;
    }
    if (!current.url || !current.sha512 || !Number.isInteger(current.size) || current.size <= 0) {
      throw new Error(`Invalid ${LATEST_MAC_NAME} file entry for ${tag}.`);
    }
    entries.push(current);
    current = undefined;
    currentFieldIndent = null;
  };
  for (const rawLine of lines) {
    if (/\s/.test(rawLine.replace(/[ \t]/g, ""))) {
      throw new Error(`Unsupported Unicode whitespace in ${LATEST_MAC_NAME}.`);
    }
    const line = rawLine.replace(/[ \t]+$/, "");
    if (!line.replace(/[ \t]+/g, "")) {
      continue;
    }
    if (inFiles) {
      const listItem = line.match(/^( +)-(?:( +)(.+))?$/);
      if (listItem) {
        const dashIndent = listItem[1].length;
        if (listDashIndent === null) {
          listDashIndent = dashIndent;
        } else if (dashIndent !== listDashIndent) {
          throw new Error(`Inconsistent list indentation in ${LATEST_MAC_NAME} files: ${line}`);
        }
        flush();
        current = {};
        if (listItem[3] !== undefined) {
          currentFieldIndent = dashIndent + 1 + listItem[2].length;
          const inlineKv = listItem[3].match(/^([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)$/);
          if (!inlineKv) {
            throw new Error(`Unsupported list item in ${LATEST_MAC_NAME} files: ${line.trim()}`);
          }
          assignField(current, inlineKv[1], inlineKv[2]);
        }
        continue;
      }
      if (/^[ \t]/.test(line)) {
        if (!current) {
          throw new Error(`Unexpected indented line in ${LATEST_MAC_NAME} files: ${line.trim()}`);
        }
        const fieldKv = line.match(/^( +)([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)$/);
        if (!fieldKv) {
          throw new Error(`Malformed field in ${LATEST_MAC_NAME} files: ${line.trim()}`);
        }
        const indent = fieldKv[1].length;
        if (currentFieldIndent === null) {
          if (indent <= listDashIndent) {
            throw new Error(`Invalid field indentation in ${LATEST_MAC_NAME} files: ${line}`);
          }
          currentFieldIndent = indent;
        } else if (indent !== currentFieldIndent) {
          throw new Error(`Inconsistent field indentation in ${LATEST_MAC_NAME} files: ${line}`);
        }
        assignField(current, fieldKv[2], fieldKv[3]);
        continue;
      }
      flush();
      inFiles = false;
    }
    if (line === "files:") {
      if (sawFiles) {
        throw new Error(`Duplicate files section in ${LATEST_MAC_NAME}.`);
      }
      sawFiles = true;
      inFiles = true;
      continue;
    }
    const kv = line.match(/^([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)$/);
    if (!kv) {
      throw new Error(`Unsupported top-level line in ${LATEST_MAC_NAME}: ${line}`);
    }
    const [, key, rawVal] = kv;
    if (key === "files") {
      throw new Error(`Unsupported inline files syntax in ${LATEST_MAC_NAME}.`);
    }
    const val = unquoteYamlScalar(rawVal);
    if (key === "version") {
      if (version !== undefined) {
        throw new Error(`Duplicate version field in ${LATEST_MAC_NAME}.`);
      }
      version = val;
    } else if (key === "path") {
      if (topPath !== undefined) {
        throw new Error(`Duplicate path field in ${LATEST_MAC_NAME}.`);
      }
      topPath = val;
    } else if (key === "sha512") {
      if (topSha512 !== undefined) {
        throw new Error(`Duplicate sha512 field in ${LATEST_MAC_NAME}.`);
      }
      topSha512 = val;
    }
  }
  flush();

  if (version !== expectedVersion) {
    throw new Error(
      `${LATEST_MAC_NAME} version mismatch: expected ${expectedVersion}, got ${version ?? "<missing>"}.`,
    );
  }
  const expectedFiles = new Set([names.zip, names.dmg]);
  const seen = new Set();
  for (const entry of entries) {
    if (!expectedFiles.has(entry.url)) {
      throw new Error(`${LATEST_MAC_NAME} contains unexpected file entry: ${entry.url}.`);
    }
    if (seen.has(entry.url)) {
      throw new Error(`${LATEST_MAC_NAME} contains duplicate file entry: ${entry.url}.`);
    }
    seen.add(entry.url);
    const meta = metaByName.get(entry.url);
    if (!meta || entry.sha512 !== meta.sha512 || entry.size !== meta.size) {
      throw new Error(`${LATEST_MAC_NAME} digest/size mismatch for ${entry.url}.`);
    }
  }
  if (seen.size !== expectedFiles.size) {
    throw new Error(`${LATEST_MAC_NAME} must include both ${names.zip} and ${names.dmg}.`);
  }
  const zipMeta = metaByName.get(names.zip);
  if (topPath !== undefined && topPath !== names.zip) {
    throw new Error(`${LATEST_MAC_NAME} path mismatch: expected ${names.zip}, got ${topPath}.`);
  }
  if (topSha512 !== undefined && topSha512 !== zipMeta?.sha512) {
    throw new Error(`${LATEST_MAC_NAME} top-level sha512 mismatch for ${names.zip}.`);
  }
}

export function computeMacNonManifestSetHash(digestByName, names) {
  const sorted = [...names.nonManifest].sort((a, b) => a.localeCompare(b, "en"));
  const lines = [];
  for (const name of sorted) {
    const digest = digestByName.get(name);
    if (typeof digest !== "string" || !/^sha256:[a-f0-9]{64}$/i.test(digest)) {
      return null;
    }
    lines.push(`${digest.slice(7).toLowerCase()}  ${name}\n`);
  }
  return createHash("sha256").update(lines.join(""), "utf8").digest("hex");
}

export function stampLatestMacManifest(rawText, setHash) {
  if (typeof setHash !== "string" || !/^[a-f0-9]{64}$/i.test(setHash)) {
    throw new Error(`Invalid macOS set hash: ${setHash}`);
  }
  const eol = rawText.includes("\r\n") ? "\r\n" : "\n";
  const lines = rawText.split(/\r?\n/).filter((line) => !/^nipcatMacSetSha256:\s*/i.test(line));
  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  lines.push(`${MAC_SET_HASH_KEY}: '${setHash.toLowerCase()}'`);
  return `${lines.join(eol)}${eol}`;
}

export function parseLatestMacSetHash(rawText) {
  const match = String(rawText ?? "").match(MAC_SET_HASH_LINE);
  return match?.[1]?.toLowerCase() ?? null;
}

export async function stampDirectoryLatestMac({ tag, directory = "dist-release" }) {
  const names = macAssetNames(tag);
  const digestByName = new Map();
  const metaByName = new Map();
  for (const name of names.nonManifest) {
    const filePath = join(directory, name);
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Expected regular nonempty asset file: ${name}`);
    }
    const meta = await hashAssetFile(filePath);
    digestByName.set(name, meta.sha256);
    metaByName.set(name, meta);
  }
  const manifestPath = join(directory, LATEST_MAC_NAME);
  const rawText = readFileSync(manifestPath, "utf8");
  validateLatestMacManifest(rawText, tag, metaByName);
  const setHash = computeMacNonManifestSetHash(digestByName, names);
  writeFileSync(manifestPath, stampLatestMacManifest(rawText, setHash), "utf8");
  return setHash;
}

function makeApi(repo, token, request = fetch, { pause = sleep, retryDelayMs = 2_000 } = {}) {
  const assetTextCache = new Map();
  const api = async (path, method = "GET", data, contentType = "application/json") => {
    const isBlob = data instanceof Blob;
    const headers = { Accept: "application/vnd.github+json" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    if (isBlob) {
      headers["Content-Type"] = contentType;
      headers["Content-Length"] = String(data.size);
    } else if (data !== undefined) {
      headers["Content-Type"] = "application/json";
    }
    const host = isBlob ? "uploads" : "api";
    const maxAttempts = method === "GET" ? 3 : 1;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      let response;
      try {
        response = await request(`https://${host}.github.com/repos/${repo}/${path}`, {
          method,
          headers,
          redirect: "error",
          signal: AbortSignal.timeout(isBlob ? 600_000 : 30_000),
          ...(data === undefined ? {} : { body: isBlob ? data : JSON.stringify(data) }),
        });
      } catch (error) {
        lastError = error;
        if (attempt < maxAttempts) {
          await pause(retryDelayMs * attempt);
          continue;
        }
        throw error;
      }
      if (!response.ok) {
        const error = new Error(`GitHub ${method} ${path} failed (HTTP ${response.status})`);
        error.status = response.status;
        if (response.status === 422) {
          try {
            error.conflict = (await response.json()).errors?.some(
              (entry) => entry.code === "already_exists",
            );
          } catch {
            error.conflict = false;
          }
        }
        if (attempt < maxAttempts && RETRYABLE_HTTP.has(response.status)) {
          lastError = error;
          await pause(retryDelayMs * attempt);
          continue;
        }
        throw error;
      }
      if (response.status !== 204 && response.status !== 202) {
        try {
          return await response.json();
        } catch (error) {
          lastError = error;
          if (attempt < maxAttempts) {
            await pause(retryDelayMs * attempt);
            continue;
          }
          throw error;
        }
      }
      return undefined;
    }
    throw lastError;
  };

  api.assetText = async (asset) => {
    const cacheable = hasValidDigest(asset);
    const cacheKey = `${asset.id}:${asset.digest?.toLowerCase?.() ?? ""}`;
    if (cacheable && assetTextCache.has(cacheKey)) {
      return assetTextCache.get(cacheKey);
    }
    const headers = { Accept: "application/octet-stream" };
    if (token) {
      headers.Authorization = `Bearer ${token}`;
    }
    const maxAttempts = 3;
    let lastError;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        let response = await request(
          `https://api.github.com/repos/${repo}/releases/assets/${asset.id}`,
          {
            method: "GET",
            headers,
            redirect: "manual",
            signal: AbortSignal.timeout(30_000),
          },
        );
        if ([301, 302, 303, 307, 308].includes(response.status)) {
          const location = response.headers.get("location");
          if (!location) {
            const error = new Error(`GitHub asset ${asset.id} redirect missing Location header.`);
            error.status = response.status;
            throw error;
          }
          response = await request(location, {
            method: "GET",
            redirect: "follow",
            signal: AbortSignal.timeout(30_000),
          });
        }
        if (!response.ok) {
          const error = new Error(
            `GitHub GET releases/assets/${asset.id} failed (HTTP ${response.status})`,
          );
          error.status = response.status;
          if (attempt < maxAttempts && RETRYABLE_HTTP.has(response.status)) {
            lastError = error;
            await pause(retryDelayMs * attempt);
            continue;
          }
          throw error;
        }
        const text = await response.text();
        if (cacheable) {
          if (assetTextCache.size > 64) {
            assetTextCache.clear();
          }
          assetTextCache.set(cacheKey, text);
        }
        return text;
      } catch (error) {
        if (error.status && !RETRYABLE_HTTP.has(error.status)) {
          throw error;
        }
        lastError = error;
        if (attempt < maxAttempts) {
          await pause(retryDelayMs * attempt);
          continue;
        }
        throw error;
      }
    }
    throw lastError;
  };

  return api;
}

export async function readRelease(client, tag, _retryOn404 = true) {
  const names = macAssetNames(tag);
  const release = await client(`releases/tags/${tag}`);
  if (release.draft !== false || release.tag_name !== tag) {
    throw new Error(`Expected published release for ${tag}, got draft=${release.draft}`);
  }
  const assets = release.assets ?? [];
  const uploaded = assets.filter(isUploaded);
  const files = uploaded.map((asset) => asset.name);
  const nonManifestReady = names.nonManifest.every((name) => files.includes(name));
  const macNonManifestAssets = uploaded.filter((asset) => names.nonManifest.includes(asset.name));
  const macNonManifestDigestsPresent =
    nonManifestReady && macNonManifestAssets.every((asset) => hasValidDigest(asset));
  const allLatestMacAssets = assets.filter((asset) => asset.name === LATEST_MAC_NAME);
  const uploadedLatestMacs = allLatestMacAssets.filter(isUploaded);
  const hasInvalidLatestMacState = allLatestMacAssets.some((asset) => !isUploaded(asset));
  const hasPrematureLatestMac = !nonManifestReady && allLatestMacAssets.length > 0;

  let macManifestConsistent = false;
  let hasMismatchedLatestMac = false;
  if (
    macNonManifestDigestsPresent &&
    uploadedLatestMacs.length === 1 &&
    !hasInvalidLatestMacState
  ) {
    if (typeof client.assetText === "function") {
      const expectedMacSetHash = computeMacNonManifestSetHash(
        new Map(macNonManifestAssets.map((asset) => [asset.name, asset.digest.toLowerCase()])),
        names,
      );
      let manifestText;
      try {
        manifestText = await client.assetText(uploadedLatestMacs[0]);
      } catch (error) {
        if (error.status === 404 && _retryOn404) {
          return readRelease(client, tag, false);
        }
        throw error;
      }
      const manifestSetHash = parseLatestMacSetHash(manifestText);
      macManifestConsistent = Boolean(expectedMacSetHash && manifestSetHash === expectedMacSetHash);
      hasMismatchedLatestMac = !macManifestConsistent;
    }
  } else if (nonManifestReady && (hasInvalidLatestMacState || uploadedLatestMacs.length > 1)) {
    macManifestConsistent = false;
    hasMismatchedLatestMac = true;
  }

  const hasInvalidLatestMac = hasPrematureLatestMac || hasMismatchedLatestMac;
  const assetsReady =
    nonManifestReady &&
    macNonManifestDigestsPresent &&
    uploadedLatestMacs.length === 1 &&
    !hasInvalidLatestMac &&
    macManifestConsistent;

  // Exclude latest-mac.yml from checksums/notes whenever the macOS asset set is not consistently verified.
  const validUploadedNonSums = uploaded.filter(
    (asset) => asset.name !== SHA256SUMS_NAME && (assetsReady || asset.name !== LATEST_MAC_NAME),
  );
  const validFiles = assetsReady ? files : files.filter((name) => name !== LATEST_MAC_NAME);
  const hasUploadedNonSums = validUploadedNonSums.length > 0;
  const allDigestsPresent =
    hasUploadedNonSums && validUploadedNonSums.every((asset) => hasValidDigest(asset));
  const expectedSums = allDigestsPresent ? buildSha256Sums(validUploadedNonSums) : null;
  const allSumsAssets = assets.filter((asset) => asset.name === SHA256SUMS_NAME);
  const uploadedSumsAssets = allSumsAssets.filter(isUploaded);
  const uploadedSumsAsset = uploadedSumsAssets[0];
  const hasInvalidSumsAsset = allSumsAssets.some((asset) => !isUploaded(asset));
  const sumsReady = Boolean(
    !hasInvalidLatestMac &&
    expectedSums &&
    allDigestsPresent &&
    !hasInvalidSumsAsset &&
    uploadedSumsAssets.length === 1 &&
    uploadedSumsAsset.digest?.toLowerCase() === sha256Text(expectedSums),
  );
  const sumsConverged = !hasUploadedNonSums
    ? !hasInvalidLatestMac && allSumsAssets.length === 0
    : Boolean(allDigestsPresent && sumsReady);
  const expectedBody = updateDownloadBlock(release.body ?? "", validFiles, tag);
  const notesReady = expectedBody === (release.body ?? "");
  return {
    ...release,
    assets,
    files,
    nonManifestReady,
    macNonManifestDigestsPresent,
    macManifestConsistent,
    assetsReady,
    hasUploadedNonSums,
    allDigestsPresent,
    expectedSums,
    allSumsAssets,
    uploadedSumsAsset,
    sumsAsset: uploadedSumsAsset,
    hasInvalidSumsAsset,
    hasPrematureLatestMac,
    hasMismatchedLatestMac,
    hasInvalidLatestMac,
    sumsReady,
    sumsConverged,
    expectedBody,
    notesReady,
    ready: assetsReady && sumsConverged && notesReady && !hasInvalidLatestMac,
  };
}

async function deleteAssetIgnoring404(client, assetId) {
  try {
    await client(`releases/assets/${assetId}`, "DELETE");
    return true;
  } catch (error) {
    if (error.status === 404) {
      return false;
    }
    throw error;
  }
}

async function waitForReleaseDigests(
  client,
  tag,
  initialRelease,
  { pause, digestRetries, digestRetryMs },
) {
  let release = initialRelease;
  for (let attempt = 1; attempt <= digestRetries; attempt++) {
    const missingNonSums = release.hasUploadedNonSums && !release.allDigestsPresent;
    const missingSumsDigest =
      Boolean(release.uploadedSumsAsset) && !hasValidDigest(release.uploadedSumsAsset);
    if (!missingNonSums && !missingSumsDigest) {
      return release;
    }
    await pause(digestRetryMs);
    release = await readRelease(client, tag);
  }
  return release;
}

/**
 * Idempotently refreshes `SHA256SUMS.txt` and the `nipcat-downloads` block and returns the settled snapshot.
 */
export async function finalizeReleaseSnapshot({
  tag,
  token,
  client: providedClient,
  request,
  pause = sleep,
  now = Date.now,
  digestRetries = 5,
  digestRetryMs = 2_000,
  maxRounds = 3,
  sumsStarterGraceMs = 30_000,
  requireMacReady = false,
}) {
  const client = providedClient ?? makeApi(PUBLIC_REPO, token, request, { pause });
  let changed = false;
  let lastRelease;

  const returnIfReady = (release) => {
    if (requireMacReady && !release.ready) {
      throw new Error(`macOS assets for ${tag} are not ready after finalization.`);
    }
    return { changed, release };
  };

  for (let round = 1; round <= maxRounds; round++) {
    let release = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
      pause,
      digestRetries,
      digestRetryMs,
    });
    lastRelease = release;
    if (release.hasUploadedNonSums && !release.allDigestsPresent) {
      throw new Error(`GitHub has not populated sha256 digests for ${tag} assets.`);
    }

    if (release.sumsConverged && release.notesReady && !release.hasInvalidLatestMac) {
      return returnIfReady(release);
    }

    if (release.hasInvalidLatestMac) {
      const invalid = release.assets.filter((asset) => asset.name === LATEST_MAC_NAME);
      for (const asset of invalid) {
        await deleteAssetIgnoring404(client, asset.id);
      }
      changed = true;
      release = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
        pause,
        digestRetries,
        digestRetryMs,
      });
      lastRelease = release;
      if (release.hasInvalidLatestMac) {
        continue;
      }
    }

    if (!release.hasUploadedNonSums && release.allSumsAssets.length > 0) {
      for (const asset of release.allSumsAssets) {
        await deleteAssetIgnoring404(client, asset.id);
      }
      changed = true;
      release = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
        pause,
        digestRetries,
        digestRetryMs,
      });
      lastRelease = release;
      if (!release.hasUploadedNonSums && release.allSumsAssets.length > 0) {
        continue;
      }
    }

    if (release.hasUploadedNonSums && !release.allDigestsPresent) {
      throw new Error(`GitHub has not populated sha256 digests for ${tag} assets.`);
    }

    if (release.expectedSums && !release.sumsReady) {
      const youngStarters = release.allSumsAssets.filter((asset) => {
        if (isUploaded(asset)) {
          return false;
        }
        const updatedMs = Date.parse(asset.updated_at);
        return Number.isFinite(updatedMs) && now() - updatedMs < sumsStarterGraceMs;
      });
      if (youngStarters.length > 0) {
        await pause(sumsStarterGraceMs);
        const rechecked = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
          pause,
          digestRetries,
          digestRetryMs,
        });
        const changedWhileWaiting = youngStarters.some((orig) => {
          const cur = rechecked.allSumsAssets.find((asset) => asset.id === orig.id);
          return (
            !cur ||
            cur.state !== orig.state ||
            cur.size !== orig.size ||
            cur.updated_at !== orig.updated_at
          );
        });
        release = rechecked;
        lastRelease = release;
        if (release.sumsConverged && release.notesReady && !release.hasInvalidLatestMac) {
          return returnIfReady(release);
        }
        if (
          changedWhileWaiting ||
          !release.hasUploadedNonSums ||
          !release.allDigestsPresent ||
          release.sumsReady
        ) {
          continue;
        }
      }

      for (const asset of release.allSumsAssets) {
        await deleteAssetIgnoring404(client, asset.id);
      }
      const blob = new Blob([release.expectedSums], { type: "text/plain; charset=utf-8" });
      try {
        await client(
          `releases/${release.id}/assets?name=${encodeURIComponent(SHA256SUMS_NAME)}`,
          "POST",
          blob,
          "text/plain; charset=utf-8",
        );
        changed = true;
      } catch (error) {
        if (!error.conflict) {
          throw error;
        }
        continue;
      }
      release = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
        pause,
        digestRetries,
        digestRetryMs,
      });
      lastRelease = release;
    }

    if (!release.notesReady) {
      await client(`releases/${release.id}`, "PATCH", { body: release.expectedBody });
      changed = true;
      release = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
        pause,
        digestRetries,
        digestRetryMs,
      });
      lastRelease = release;
    }

    if (release.sumsConverged && release.notesReady && !release.hasInvalidLatestMac) {
      return returnIfReady(release);
    }
  }

  if (lastRelease?.hasUploadedNonSums && !lastRelease.allDigestsPresent) {
    throw new Error(`GitHub has not populated sha256 digests for ${tag} assets.`);
  }
  throw new Error(`Release finalization did not converge for ${tag} after ${maxRounds} rounds.`);
}

/**
 * Checks whether all macOS assets (and digests) are already ready; when authenticated, finalizes SHA and notes too.
 */
export async function checkReleaseReady({
  tag,
  token,
  isCheck = false,
  request,
  pause = sleep,
  now = Date.now,
  digestRetries = 5,
  digestRetryMs = 2_000,
}) {
  const client = makeApi(PUBLIC_REPO, token, request, { pause });
  try {
    const release = await waitForReleaseDigests(client, tag, await readRelease(client, tag), {
      pause,
      digestRetries,
      digestRetryMs,
    });
    if (!release.assetsReady || !release.allDigestsPresent || release.hasInvalidLatestMac) {
      return false;
    }
    if (token && !isCheck) {
      const { release: settled } = await finalizeReleaseSnapshot({
        tag,
        token,
        client,
        pause,
        now,
        digestRetries,
        digestRetryMs,
        requireMacReady: false,
      });
      return settled.ready;
    }
    return true;
  } catch (error) {
    if (!isCheck || token || ![403, 404, 429].includes(error.status)) {
      throw error;
    }
    if (error.status !== 404) {
      console.warn(
        `::warning::Anonymous GitHub API check returned HTTP ${error.status}. Continuing packaging.`,
      );
    }
    return false;
  }
}

/**
 * Idempotently refreshes `SHA256SUMS.txt` and the `nipcat-downloads` block from actual remote assets.
 */
export async function finalizeRelease(options) {
  return (await finalizeReleaseSnapshot(options)).changed;
}

function macAssetsSnapshot(release, names) {
  return (release.assets ?? [])
    .filter((asset) => names.all.includes(asset.name))
    .sort((a, b) => a.name.localeCompare(b.name, "en"));
}

function macSignature(release, names) {
  return JSON.stringify(
    macAssetsSnapshot(release, names).map((a) => [a.id, a.state, a.size, a.digest, a.updated_at]),
  );
}

function allDigestsMatch(release, targetNames, localDigests) {
  return targetNames.every((name) => {
    const asset = release.assets.find((entry) => entry.name === name);
    return asset && isUploaded(asset) && asset.digest?.toLowerCase() === localDigests.get(name);
  });
}

export async function publish({
  tag,
  token,
  directory = "release-assets",
  request,
  pause = sleep,
  now = Date.now,
  quiescenceAgeMs = 3 * 60_000,
  starterStaleMs = 12 * 60_000,
  waitMs = 15_000,
  maxQuiescencePolls = 12,
  maxTotalPolls = 50,
  maxCycles = 3,
  digestRetries = 3,
  digestRetryMs = 2_000,
}) {
  const names = macAssetNames(tag);
  const client = makeApi(PUBLIC_REPO, token, request, { pause });
  const dirEntries = readdirSync(directory).sort();
  if (
    dirEntries.length !== names.all.length ||
    !names.all.every((name) => dirEntries.includes(name))
  ) {
    throw new Error(
      `Invalid macOS asset set for ${tag}. Expected [${names.all.join(", ")}], got [${dirEntries.join(", ")}].`,
    );
  }
  const filesByName = new Map();
  const localDigests = new Map();
  const localMetaByName = new Map();
  for (const name of names.nonManifest) {
    const filePath = join(directory, name);
    const stat = lstatSync(filePath);
    if (!stat.isFile() || stat.size <= 0) {
      throw new Error(`Expected regular nonempty asset file: ${name}`);
    }
    const meta = await hashAssetFile(filePath);
    filesByName.set(name, filePath);
    localDigests.set(name, meta.sha256);
    localMetaByName.set(name, meta);
  }
  const manifestPath = join(directory, LATEST_MAC_NAME);
  const manifestStat = lstatSync(manifestPath);
  if (!manifestStat.isFile() || manifestStat.size <= 0) {
    throw new Error(`Expected regular nonempty asset file: ${LATEST_MAC_NAME}`);
  }
  const rawManifestText = readFileSync(manifestPath, "utf8");
  validateLatestMacManifest(rawManifestText, tag, localMetaByName);
  const localSetHash = computeMacNonManifestSetHash(localDigests, names);
  const stampedManifestText = stampLatestMacManifest(rawManifestText, localSetHash);
  filesByName.set(LATEST_MAC_NAME, manifestPath);
  localDigests.set(LATEST_MAC_NAME, sha256Text(stampedManifestText));

  const ownedIds = new Set();

  async function tryYieldToCleanPeer(rel) {
    if (!rel.assetsReady) {
      return false;
    }
    const { release: settled } = await finalizeReleaseSnapshot({
      tag,
      token,
      client,
      pause,
      now,
    });
    return settled.ready && settled.assetsReady;
  }

  async function waitForMacDigests(initialRelease, targetNames) {
    let current = initialRelease;
    for (let attempt = 1; attempt <= digestRetries; attempt++) {
      const missingDigest = targetNames.some((name) => {
        const asset = current.assets.find((entry) => entry.name === name);
        return asset && isUploaded(asset) && !hasValidDigest(asset);
      });
      if (!missingDigest) {
        return current;
      }
      await pause(digestRetryMs);
      current = await readRelease(client, tag);
    }
    return current;
  }

  async function awaitQuiescenceOrWinner(currentRelease) {
    const conflicts = macAssetsSnapshot(currentRelease, names).filter(
      (asset) => !isUploaded(asset) || asset.digest?.toLowerCase() !== localDigests.get(asset.name),
    );
    const nowMs = now();
    const anyRecent = conflicts.some((asset) => {
      const updatedMs = Date.parse(asset.updated_at);
      if (!Number.isFinite(updatedMs)) {
        return false;
      }
      const ageMs = nowMs - updatedMs;
      return !isUploaded(asset) ? ageMs < starterStaleMs : ageMs < quiescenceAgeMs;
    });
    if (!anyRecent) {
      return { outcome: "takeover", release: currentRelease };
    }
    let prevSig = macSignature(currentRelease, names);
    let latest = currentRelease;
    let idlePolls = 0;
    for (let total = 0; total < maxTotalPolls; total++) {
      await pause(waitMs);
      latest = await readRelease(client, tag);
      if (await tryYieldToCleanPeer(latest)) {
        return { outcome: "winner_finished", release: latest };
      }
      const nextSig = macSignature(latest, names);
      const hasYoungStarter = macAssetsSnapshot(latest, names).some((asset) => {
        if (isUploaded(asset)) {
          return false;
        }
        const updatedMs = Date.parse(asset.updated_at);
        return Number.isFinite(updatedMs) && now() - updatedMs < starterStaleMs;
      });
      if (nextSig !== prevSig) {
        prevSig = nextSig;
        idlePolls = 0;
        continue;
      }
      idlePolls += 1;
      // Do not treat an active 0-byte starter asset as abandoned before starterStaleMs elapses.
      if (!hasYoungStarter && idlePolls >= maxQuiescencePolls) {
        return { outcome: "takeover", release: latest };
      }
    }
    throw new Error(`Conflicting macOS upload for ${tag} remained active past timeout.`);
  }

  async function clearAllMacAssets(snapshotRelease) {
    const fresh = await readRelease(client, tag);
    if (fresh.assetsReady) {
      return { reason: "winner_finished", release: fresh };
    }
    if (
      fresh.id !== snapshotRelease.id ||
      macSignature(fresh, names) !== macSignature(snapshotRelease, names)
    ) {
      return { reason: "changed", release: fresh };
    }
    for (const asset of macAssetsSnapshot(snapshotRelease, names)) {
      await deleteAssetIgnoring404(client, asset.id);
      ownedIds.delete(asset.id);
    }
    return { reason: "cleared", release: await readRelease(client, tag) };
  }

  for (let cycle = 1; cycle <= maxCycles; cycle++) {
    let release = await waitForMacDigests(await readRelease(client, tag), names.all);
    if (await tryYieldToCleanPeer(release)) {
      return false;
    }

    // Delete premature latest-mac.yml whenever any of the 4 non-manifest files is missing.
    if (release.hasPrematureLatestMac) {
      const premature = release.assets.filter((asset) => asset.name === LATEST_MAC_NAME);
      for (const asset of premature) {
        await deleteAssetIgnoring404(client, asset.id);
        ownedIds.delete(asset.id);
      }
      release = await waitForMacDigests(await readRelease(client, tag), names.all);
    }

    const existingConflicts = macAssetsSnapshot(release, names).filter(
      (asset) => !isUploaded(asset) || asset.digest?.toLowerCase() !== localDigests.get(asset.name),
    );
    if (existingConflicts.length > 0) {
      const waited = await awaitQuiescenceOrWinner(release);
      if (waited.outcome === "winner_finished") {
        return false;
      }
      const cleared = await clearAllMacAssets(waited.release);
      if (cleared.reason === "winner_finished") {
        if (await tryYieldToCleanPeer(cleared.release)) {
          return false;
        }
        continue;
      }
      if (cleared.reason === "changed") {
        continue;
      }
      release = cleared.release;
    }

    // Strictly upload dmg -> zip -> dmg.blockmap -> zip.blockmap -> latest-mac.yml LAST.
    let retryCycle = false;
    for (const name of names.all) {
      const existing = release.assets.find((asset) => asset.name === name);
      if (
        existing &&
        isUploaded(existing) &&
        existing.digest?.toLowerCase() === localDigests.get(name)
      ) {
        ownedIds.add(existing.id);
        continue;
      }
      if (name === LATEST_MAC_NAME) {
        const beforeLatest = await waitForMacDigests(
          await readRelease(client, tag),
          names.nonManifest,
        );
        if (await tryYieldToCleanPeer(beforeLatest)) {
          return false;
        }
        if (
          beforeLatest.id !== release.id ||
          !allDigestsMatch(beforeLatest, names.nonManifest, localDigests)
        ) {
          retryCycle = true;
          break;
        }
        release = beforeLatest;
      }
      const blob =
        name === LATEST_MAC_NAME
          ? new Blob([stampedManifestText], { type: "application/octet-stream" })
          : await openAsBlob(filesByName.get(name));
      try {
        const created = await client(
          `releases/${release.id}/assets?name=${encodeURIComponent(name)}`,
          "POST",
          blob,
          "application/octet-stream",
        );
        if (created?.id) {
          ownedIds.add(created.id);
        }
        release = await waitForMacDigests(await readRelease(client, tag), [name]);
      } catch (error) {
        if (error.conflict) {
          retryCycle = true;
          break;
        }
        throw error;
      }
    }
    if (retryCycle) {
      continue;
    }

    const final = await waitForMacDigests(await readRelease(client, tag), names.all);
    if (final.id !== release.id) {
      continue;
    }
    if (!allDigestsMatch(final, names.all, localDigests)) {
      const latestAsset = final.assets.find((asset) => asset.name === LATEST_MAC_NAME);
      if (
        latestAsset &&
        (ownedIds.has(latestAsset.id) ||
          (isUploaded(latestAsset) &&
            latestAsset.digest?.toLowerCase() === localDigests.get(LATEST_MAC_NAME)))
      ) {
        // Our manifest ended up paired with a foreign binary; remove our manifest before retrying.
        await deleteAssetIgnoring404(client, latestAsset.id);
        ownedIds.delete(latestAsset.id);
        continue;
      }
      if (await tryYieldToCleanPeer(final)) {
        return false;
      }
      continue;
    }
    const { release: postFinal } = await finalizeReleaseSnapshot({
      tag,
      token,
      client,
      pause,
      now,
    });
    if (
      postFinal.id === release.id &&
      postFinal.ready &&
      allDigestsMatch(postFinal, names.all, localDigests)
    ) {
      return true;
    }
    const postLatest = postFinal.assets.find((asset) => asset.name === LATEST_MAC_NAME);
    if (
      postLatest &&
      (ownedIds.has(postLatest.id) ||
        postLatest.digest?.toLowerCase() === localDigests.get(LATEST_MAC_NAME))
    ) {
      await deleteAssetIgnoring404(client, postLatest.id);
      ownedIds.delete(postLatest.id);
    }
    if (await tryYieldToCleanPeer(postFinal)) {
      return false;
    }
    continue;
  }

  throw new Error(
    `Failed to coherently publish macOS assets for ${tag} after ${maxCycles} cycles.`,
  );
}

function matchesRun(run, tag, isPublic, requestId) {
  const title = run.display_title || run.name || "";
  const exact = isPublic ? `Nipcat macOS Backfill ${tag}` : `Private T3 Code macOS Build ${tag}`;
  if (requestId) {
    return title === `${exact} #${requestId}`;
  }
  return title === exact || title.startsWith(`${exact} #`);
}

async function listWorkflowRuns(client, tag, isPublic, status, requestId) {
  const file = isPublic ? BACKFILL_WORKFLOW : PRIVATE_WORKFLOW;
  const result = [];
  for (let page = 1; ; page++) {
    const params = new URLSearchParams({ per_page: "100", page: String(page) });
    if (status) {
      params.set("status", status);
    }
    const { workflow_runs: list = [] } = await client(`actions/workflows/${file}/runs?${params}`);
    result.push(...list.filter((run) => matchesRun(run, tag, isPublic, requestId)));
    if (list.length < 100 || (!status && result.length)) {
      return result;
    }
  }
}

export async function cancelPeer({ tag, builderRepo, isPublic, token, request }) {
  if (!token || (!isPublic && !isValidBuilderRepo(builderRepo))) {
    notice("Peer cancellation is disabled. Configure a repository-scoped Actions write token.");
    return;
  }
  const client = makeApi(isPublic ? PUBLIC_REPO : builderRepo, token, request);
  try {
    const ids = new Set();
    for (const status of ACTIVE_STATUSES) {
      for (const run of await listWorkflowRuns(client, tag, isPublic, status)) {
        if (ACTIVE_STATUSES.includes(run.status)) {
          ids.add(run.id);
        }
      }
    }
    for (const id of ids) {
      try {
        await client(`actions/runs/${id}/cancel`, "POST");
      } catch (error) {
        notice(
          `Could not cancel peer run ${id} (HTTP ${error.status ?? "unavailable"}). Check Actions write access.`,
        );
      }
    }
  } catch (error) {
    notice(`Cannot list peer runs (HTTP ${error.status ?? "unavailable"}). Check Actions access.`);
  }
}

export function lostQueue(job) {
  return (
    job?.conclusion === "cancelled" &&
    !job.runner_name &&
    !job.steps?.length &&
    Date.parse(job.completed_at) - Date.parse(job.created_at) >= 15 * 60_000 - 5_000
  );
}

async function privateRunState({ builderRepo, builderToken, request, tag, requestId, pause }) {
  if (!isValidBuilderRepo(builderRepo) || !builderToken) {
    return "unknown";
  }
  const client = makeApi(builderRepo, builderToken, request, { pause });
  let fallback = "unknown";
  try {
    const found = await listWorkflowRuns(client, tag, false, undefined, requestId);
    const latest = found[0];
    if (!latest) {
      return "missing";
    }
    if (latest.status === "completed") {
      return latest.conclusion || "failure";
    }
    if (latest.status === "in_progress") {
      fallback = "in_progress";
      const { jobs = [] } = await client(`actions/runs/${latest.id}/jobs`);
      if (jobs.some((job) => job.name === "build" && job.status === "queued")) {
        return "queued";
      }
    }
    return latest.status;
  } catch {
    notice("Private status unavailable. Check Actions read access.");
    return fallback;
  }
}

/**
 * Watches the dispatched private Mac Air run matching `requestId`. If it disconnects/fails
 * while `!assetsReady`, re-queues a 24h private job (when offline) and falls back to cloud `macos-15`.
 */
export async function watchPrivate({
  tag,
  token,
  builderRepo,
  builderToken,
  commitSha,
  requestId = "",
  sourceRunId = "",
  request,
  pause = sleep,
  now = Date.now,
  pollMs = 30_000,
  appearGraceMs = 3 * 60_000,
  maxWaitMs = 35 * 60_000,
}) {
  const publicClient = makeApi(PUBLIC_REPO, token, request, { pause });
  const start = now();

  async function maybeRedispatchOffline() {
    if (!builderToken || !isValidBuilderRepo(builderRepo) || !commitSha) {
      return false;
    }
    const { online } = await probeBuilderRunners({ builderRepo, builderToken, request });
    if (online) {
      return false;
    }
    try {
      const res = await dispatchPrivateBuild({
        builderRepo,
        builderToken,
        payload: {
          tag,
          version: tag.replace(/^v/, ""),
          commit_sha: commitSha,
          source_repo: PUBLIC_REPO,
          source_run_id: sourceRunId,
          request_id: requestId,
        },
        request,
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  while (true) {
    const release = await readRelease(publicClient, tag);
    if (release.assetsReady) {
      if (!token) {
        return { fallbackCloud: false, reason: "already_ready", redispatched: false };
      }
      const { release: settled } = await finalizeReleaseSnapshot({
        tag,
        token,
        client: publicClient,
        pause,
        now,
      });
      if (settled.ready) {
        return { fallbackCloud: false, reason: "already_ready", redispatched: false };
      }
    }
    const state = await privateRunState({
      builderRepo,
      builderToken,
      request,
      tag,
      requestId,
      pause,
    });
    const elapsed = now() - start;

    if (state === "success") {
      const recheck = await readRelease(publicClient, tag);
      if (recheck.assetsReady) {
        if (!token) {
          return { fallbackCloud: false, reason: "private_succeeded", redispatched: false };
        }
        const { release: settled } = await finalizeReleaseSnapshot({
          tag,
          token,
          client: publicClient,
          pause,
          now,
        });
        if (settled.ready) {
          return { fallbackCloud: false, reason: "private_succeeded", redispatched: false };
        }
      }
      return {
        fallbackCloud: true,
        reason: "private_succeeded_assets_missing",
        redispatched: false,
      };
    }
    if (["failure", "cancelled", "timed_out", "startup_failure", "stale"].includes(state)) {
      const redispatched = await maybeRedispatchOffline();
      return { fallbackCloud: true, reason: `private_failed:${state}`, redispatched };
    }
    if (state === "missing" && elapsed >= appearGraceMs) {
      const redispatched = await maybeRedispatchOffline();
      return { fallbackCloud: true, reason: "private_run_missing", redispatched };
    }
    if (elapsed >= maxWaitMs) {
      return { fallbackCloud: true, reason: "private_watch_timeout", redispatched: false };
    }
    await pause(pollMs);
  }
}

export async function reconcile(options) {
  const {
    tag,
    attempt,
    skip,
    route,
    result,
    runId,
    runAttempt,
    requestId,
    token,
    request,
    pause = sleep,
  } = options;
  if (
    skip ||
    !["race", "cloud", "private_runner"].includes(route) ||
    result !== "cancelled" ||
    ![1, 2].includes(attempt)
  ) {
    return undefined;
  }
  const client = makeApi(PUBLIC_REPO, token, request, { pause });
  const runPath = `actions/runs/${runId}`;
  if ((await readRelease(client, tag)).assetsReady) {
    return undefined;
  }
  const { jobs = [] } = await client(`${runPath}/attempts/${runAttempt}/jobs`);
  if (!lostQueue(jobs.find((job) => job.name === "build-macos"))) {
    return undefined;
  }
  for (const delay of [0, 45_000]) {
    if (delay) {
      await pause(delay);
      if ((await readRelease(client, tag)).assetsReady) {
        return undefined;
      }
    }
    const run = await client(runPath);
    if (run.status !== "in_progress" || run.conclusion) {
      return undefined;
    }
    const state = await privateRunState({ ...options, pause });
    // Historical "success" must never suppress retry while remote assets are still incomplete.
    if (state === "in_progress") {
      return undefined;
    }
    if (!delay) {
      continue;
    }
    await client(`actions/workflows/${BACKFILL_WORKFLOW}/dispatches`, "POST", {
      ref: "main",
      inputs: {
        tag,
        request_id: requestId,
        cloud_attempt: String(attempt + 1),
        skip_private_dispatch: "true",
      },
    });
    const backup = ["queued", "waiting"].includes(state)
      ? "，同时私有构建仍在 24h 队列兜底"
      : "，未确认私有构建排队";
    return `已自动补派云端第 ${attempt + 1} 轮${backup}`;
  }
  return undefined;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const tag = env.TAG;
  const token = env.GH_TOKEN;
  const builderRepo = env.NIPCAT_MAC_BUILDER_REPO;
  const mode = process.argv[2];
  const output = (key, value) => {
    if (env.GITHUB_OUTPUT) {
      appendFileSync(env.GITHUB_OUTPUT, `${key}=${value}\n`);
    }
  };
  const summarize = (text) => {
    if (env.GITHUB_STEP_SUMMARY) {
      appendFileSync(env.GITHUB_STEP_SUMMARY, `${text}\n`);
    }
  };

  if (mode === "--check" || mode === "--preflight") {
    const isCheck = mode === "--check";
    const assetsReady = await checkReleaseReady({ tag, token, isCheck });
    output(isCheck ? "already_ready" : "skip", String(assetsReady));
    if (assetsReady) {
      summarize("All required macOS assets are already available.");
    }
  } else if (mode === "--finalize") {
    output("finalized", String(await finalizeRelease({ tag, token })));
  } else if (mode === "--finalize-mac") {
    output("finalized", String(await finalizeRelease({ tag, token, requireMacReady: true })));
  } else if (mode === "--stamp-mac-manifest") {
    const setHash = await stampDirectoryLatestMac({
      tag,
      directory: process.argv[3] || "dist-release",
    });
    output("mac_set_sha256", setHash);
  } else if (mode === "--publish") {
    output("published", String(await publish({ tag, token })));
  } else if (mode === "--cancel-public" || mode === "--cancel-private") {
    await cancelPeer({ tag, token, builderRepo, isPublic: mode === "--cancel-public" });
  } else if (mode === "--watch-private") {
    const result = await watchPrivate({
      tag,
      token,
      builderRepo,
      builderToken: env.NIPCAT_MAC_BUILDER_TOKEN,
      commitSha: env.COMMIT_SHA,
      requestId: env.REQUEST_ID,
      sourceRunId: env.GITHUB_RUN_ID,
    });
    output("fallback_cloud", String(result.fallbackCloud));
    console.log(JSON.stringify(result));
    summarize(
      result.fallbackCloud
        ? `私有构建未完成（${result.reason}），已切换托管 macos-15 兜底${result.redispatched ? "并重排 24h 私有队列" : ""}。`
        : `私有构建已完成（${result.reason}）。`,
    );
  } else if (mode === "--reconcile") {
    const summary = await reconcile({
      tag,
      token,
      builderRepo,
      builderToken: env.NIPCAT_MAC_BUILDER_TOKEN,
      skip: env.SKIP === "true",
      route: env.ROUTE,
      result: env.BUILD_RESULT,
      attempt: Number(env.CLOUD_ATTEMPT),
      requestId: env.REQUEST_ID,
      runId: env.GITHUB_RUN_ID,
      runAttempt: env.GITHUB_RUN_ATTEMPT,
    });
    if (summary) {
      summarize(summary);
    }
  } else {
    throw new Error(`Unknown macOS race command: ${mode}`);
  }
}
