import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";

const { appendFileSync } = NodeFS;
const { pathToFileURL } = NodeURL;

const PUBLIC_REPO = "NipcatStudio/t3code";
const DEFAULT_LABELS = ["self-hosted", "macOS", "ARM64"];
const cloud = (reason) => ({ route: "cloud", reason });

export function isValidBuilderRepo(repo) {
  return (
    /^[\w-]+\/[\w-][\w.-]*$/.test(repo ?? "") && repo.toLowerCase() !== PUBLIC_REPO.toLowerCase()
  );
}

function apiHeaders(token) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
  };
}

/**
 * Probes the private builder repo for online runners matching all required labels.
 * Returns `{ online, idle }` (throws only when caller asks via `throwOnError`, otherwise fails closed).
 */
export async function probeBuilderRunners({
  builderRepo,
  builderToken,
  requiredLabels = DEFAULT_LABELS,
  request = fetch,
}) {
  if (!builderToken?.trim() || !isValidBuilderRepo(builderRepo)) {
    return { online: false, idle: undefined };
  }
  const api = `https://api.github.com/repos/${builderRepo}`;
  const labels = requiredLabels.map((label) => label.toLowerCase());
  const options = {
    headers: apiHeaders(builderToken),
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  };
  let online = false;
  let idle;
  try {
    for (let page = 1; ; page++) {
      const response = await request(`${api}/actions/runners?per_page=100&page=${page}`, options);
      if (!response.ok) {
        break;
      }
      const { runners = [], total_count: count = 0 } = await response.json();
      for (const runner of runners) {
        const names = (runner.labels ?? []).map((label) => String(label.name ?? "").toLowerCase());
        if (!labels.every((label) => names.includes(label))) {
          continue;
        }
        if (runner.status === "online") {
          online = true;
          if (runner.busy === false && !idle) {
            idle = runner;
          }
        }
      }
      if (idle || !runners.length || !(page * 100 < count)) {
        break;
      }
    }
  } catch {
    // A failed probe must not block dispatch fallback.
    return { online: false, idle: undefined };
  }
  return { online, idle };
}

export async function dispatchPrivateBuild({
  builderRepo,
  builderToken,
  payload,
  request = fetch,
}) {
  if (!builderToken?.trim() || !isValidBuilderRepo(builderRepo)) {
    return { ok: false, status: 0 };
  }
  const api = `https://api.github.com/repos/${builderRepo}`;
  const response = await request(`${api}/dispatches`, {
    method: "POST",
    headers: { ...apiHeaders(builderToken), "Content-Type": "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
    body: JSON.stringify({ event_type: "t3code-macos-backfill", client_payload: payload }),
  });
  return { ok: response.ok, status: response.status };
}

export async function routeMac({
  forceCloud = false,
  skipPrivateDispatch = false,
  builderRepo,
  builderToken,
  requiredLabels = DEFAULT_LABELS,
  dispatch,
  request = fetch,
}) {
  if (forceCloud) {
    return cloud("Cloud requested");
  }
  if (skipPrivateDispatch) {
    return cloud("Cloud retry");
  }
  if (!builderToken?.trim() || !isValidBuilderRepo(builderRepo)) {
    return cloud("Private builder unavailable");
  }
  const { idle: selected } = await probeBuilderRunners({
    builderRepo,
    builderToken,
    requiredLabels,
    request,
  });
  try {
    if (dispatch) {
      const dispatched = await dispatchPrivateBuild({
        builderRepo,
        builderToken,
        payload: dispatch,
        request,
      });
      if (!dispatched.ok) {
        return cloud(`Private dispatch failed (HTTP ${dispatched.status})`);
      }
    }
    if (!selected) {
      return dispatch
        ? { route: "race", reason: "Private request queued, no confirmed idle runner" }
        : cloud("No confirmed idle runner");
    }
    return {
      route: "private_runner",
      runnerName: selected.name,
      busy: selected.busy,
      reason: "Runner available",
    };
  } catch {
    return cloud("Private builder request failed or timed out");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const labels = env.NIPCAT_MAC_BUILDER_LABELS?.split(/[,\s]+/).filter(Boolean);
  const result = await routeMac({
    builderRepo: env.NIPCAT_MAC_BUILDER_REPO,
    builderToken: env.NIPCAT_MAC_BUILDER_TOKEN,
    requiredLabels: labels?.length ? labels : undefined,
    skipPrivateDispatch: env.SKIP_PRIVATE_DISPATCH === "true",
    forceCloud: env.FORCE_CLOUD === "true",
    dispatch: process.argv.includes("--dispatch")
      ? {
          tag: env.TAG,
          version: env.TAG?.replace(/^v/, "") ?? "",
          commit_sha: env.COMMIT_SHA,
          source_repo: env.GITHUB_REPOSITORY || PUBLIC_REPO,
          source_run_id: env.GITHUB_RUN_ID || "",
          request_id: env.REQUEST_ID || "",
        }
      : undefined,
  });
  console.log(`${result.route} ${result.reason}`);
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, `route=${result.route}\n`);
  }
  if (env.GITHUB_STEP_SUMMARY) {
    const heading =
      result.route === "private_runner"
        ? "已转交私有 Mac Air 构建机（含断联监听与自动兜底）"
        : result.route === "race"
          ? "私有 Mac Air 与托管 macos-15 同时排队"
          : "转入 GitHub 托管 macos-15 队列";
    appendFileSync(env.GITHUB_STEP_SUMMARY, `${heading} · ${result.reason}\n`);
  }
}
