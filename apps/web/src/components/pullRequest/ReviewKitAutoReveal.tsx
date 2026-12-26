import { EnvironmentRegistry } from "@t3tools/client-runtime/connection";
import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { executeConnectedEnvironmentHttpRequest } from "@t3tools/client-runtime/state/environmentHttpAuth";
import { createRuntimeCommand, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  normalizeThreadPullRequestKey,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { PullRequestReviewKitItem } from "@t3tools/contracts/environmentHttp";
import type { PullRequestRef } from "@t3tools/contracts/pullRequest";
import { useNavigate } from "@tanstack/react-router";
import * as Effect from "effect/Effect";
import { useGT } from "gt-react";
import { type MouseEvent, useEffect, useSyncExternalStore } from "react";

import { tunnelsEnvironmentLoopback } from "~/browser/browserTargetResolver";
import { environmentCatalog } from "~/connection/catalog";
import { connectionAtomRuntime } from "~/connection/runtime";
import { useNewThreadHandler } from "~/hooks/useHandleNewThread";
import { readLocalApi } from "~/localApi";
import { previewStateAtom } from "~/previewStateStore";
import { useRightPanelStore } from "~/rightPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useQuietThreadShellSelector } from "~/state/entities";
import { previewEnvironment } from "~/state/preview";
import { pullRequestEnvironment } from "~/state/pullRequests";
import { useEnvironmentQuery } from "~/state/query";
import { useAtomCommand } from "~/state/use-atom-command";

import { openPreviewSession } from "../preview/openPreviewSession";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";

const MICRO_BATCH_DELAY_MS = 50;
const CLIENT_CACHE_TTL_MS = 60_000;
const CLIENT_UNAVAILABLE_TTL_MS = 15_000;
const MAX_BATCH_SIZE = 50;
const MAX_STATUS_CACHE_SIZE = 512;

interface CachedReviewKitStatus {
  readonly available: boolean;
  readonly lensEmbedBaseUrl: string | null;
  readonly item: PullRequestReviewKitItem | null;
  readonly expiresAt: number;
}

interface EnvAvailabilityCache {
  readonly available: boolean;
  readonly lensEmbedBaseUrl: string | null;
  readonly expiresAt: number;
}

const EMPTY_SNAPSHOT: CachedReviewKitStatus = Object.freeze({
  available: false,
  lensEmbedBaseUrl: null,
  item: null,
  expiresAt: 0,
});

const statusCache = new Map<string, CachedReviewKitStatus>();
const envAvailability = new Map<EnvironmentId, EnvAvailabilityCache>();
const pendingUrlsByEnv = new Map<EnvironmentId, Set<string>>();
const pendingTimersByEnv = new Map<EnvironmentId, ReturnType<typeof setTimeout>>();
const inFlightKeys = new Set<string>();
const listeners = new Set<() => void>();

const reviewKitProbeCommand = createRuntimeCommand(connectionAtomRuntime, {
  label: "reviewKit.probe",
  execute: Effect.fn("reviewKit.probe")(function* (input: {
    readonly environmentId: EnvironmentId;
    readonly urls: ReadonlyArray<string>;
  }) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    return yield* registry.run(
      input.environmentId,
      executeConnectedEnvironmentHttpRequest({
        group: "pullRequests",
        method: "POST",
        url: (urls) => urls.reviewKit(),
        timeoutMs: 8_000,
        request: ({ client, headers }) =>
          client.reviewKit({
            headers,
            payload: { urls: input.urls },
          }),
      }),
    );
  }),
});

function nowMs(): number {
  return typeof performance !== "undefined" ? performance.now() : 0;
}

function cacheKey(environmentId: EnvironmentId, url: string): string {
  return `${environmentId}\n${url}`;
}

function setStatusCacheEntry(key: string, value: CachedReviewKitStatus): void {
  if (statusCache.has(key)) {
    statusCache.delete(key);
  } else if (statusCache.size >= MAX_STATUS_CACHE_SIZE) {
    const oldest = statusCache.keys().next().value;
    if (oldest !== undefined) statusCache.delete(oldest);
  }
  statusCache.set(key, value);
}

function notifyListeners(): void {
  for (const listener of listeners) {
    listener();
  }
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function flushEnvironmentBatch(environmentId: EnvironmentId): void {
  pendingTimersByEnv.delete(environmentId);
  const queued = pendingUrlsByEnv.get(environmentId);
  if (queued === undefined || queued.size === 0) return;
  pendingUrlsByEnv.delete(environmentId);

  const urls = Array.from(queued).slice(0, MAX_BATCH_SIZE);
  if (queued.size > MAX_BATCH_SIZE) {
    const rest = new Set(Array.from(queued).slice(MAX_BATCH_SIZE));
    pendingUrlsByEnv.set(environmentId, rest);
    scheduleEnvironmentBatch(environmentId);
  }

  for (const url of urls) {
    inFlightKeys.add(cacheKey(environmentId, url));
  }

  void runAtomCommand(
    appAtomRegistry,
    reviewKitProbeCommand,
    { environmentId, urls },
    { reportFailure: false },
  ).then((result) => {
    const now = nowMs();
    for (const url of urls) {
      inFlightKeys.delete(cacheKey(environmentId, url));
    }
    if (result._tag === "Failure") {
      envAvailability.set(environmentId, {
        available: false,
        lensEmbedBaseUrl: null,
        expiresAt: now + CLIENT_UNAVAILABLE_TTL_MS,
      });
      for (const url of urls) {
        setStatusCacheEntry(cacheKey(environmentId, url), {
          available: false,
          lensEmbedBaseUrl: null,
          item: null,
          expiresAt: now + CLIENT_UNAVAILABLE_TTL_MS,
        });
      }
      notifyListeners();
      return;
    }

    const data = result.value;
    envAvailability.set(environmentId, {
      available: data.available,
      lensEmbedBaseUrl: data.lensEmbedBaseUrl,
      expiresAt: now + (data.available ? CLIENT_CACHE_TTL_MS : CLIENT_UNAVAILABLE_TTL_MS),
    });

    const ttl = data.available ? CLIENT_CACHE_TTL_MS : CLIENT_UNAVAILABLE_TTL_MS;
    for (const url of urls) {
      const item = data.items[url] ?? null;
      setStatusCacheEntry(cacheKey(environmentId, url), {
        available: data.available,
        lensEmbedBaseUrl: data.lensEmbedBaseUrl,
        item,
        expiresAt: now + ttl,
      });
    }
    notifyListeners();
  });
}

function scheduleEnvironmentBatch(environmentId: EnvironmentId): void {
  if (pendingTimersByEnv.has(environmentId)) return;
  const timer = setTimeout(() => {
    flushEnvironmentBatch(environmentId);
  }, MICRO_BATCH_DELAY_MS);
  pendingTimersByEnv.set(environmentId, timer);
}

function enqueueReviewKitProbe(environmentId: EnvironmentId, url: string): void {
  const now = nowMs();
  const envCache = envAvailability.get(environmentId);
  if (envCache !== undefined && !envCache.available && envCache.expiresAt > now) {
    return;
  }
  const key = cacheKey(environmentId, url);
  const existing = statusCache.get(key);
  if (existing !== undefined && existing.expiresAt > now) {
    return;
  }
  if (inFlightKeys.has(key)) return;

  let set = pendingUrlsByEnv.get(environmentId);
  if (set === undefined) {
    set = new Set();
    pendingUrlsByEnv.set(environmentId, set);
  }
  if (!set.has(url)) {
    set.add(url);
    scheduleEnvironmentBatch(environmentId);
  }
}

function useReviewKitMrStatus(
  environmentId: EnvironmentId | null,
  url: string | null,
  enabled = true,
): CachedReviewKitStatus {
  const activeKey =
    enabled && environmentId !== null && url !== null ? cacheKey(environmentId, url) : null;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- enqueues a debounced environment HTTP micro-batch probe outside render
  useEffect(() => {
    if (activeKey !== null && environmentId !== null && url !== null) {
      enqueueReviewKitProbe(environmentId, url);
    }
  }, [activeKey, environmentId, url]);
  return useSyncExternalStore(
    subscribe,
    () => (activeKey === null ? EMPTY_SNAPSHOT : (statusCache.get(activeKey) ?? EMPTY_SNAPSHOT)),
    () => EMPTY_SNAPSHOT,
  );
}

function normalizeMrParam(raw: string): string {
  return raw.trim().replace(/\/+$/u, "");
}

function buildReviewHubEmbedUrl(lensEmbedBaseUrl: string, mrUrl: string): string {
  const base = lensEmbedBaseUrl.replace(/\/+$/u, "");
  return `${base}/?mr=${encodeURIComponent(mrUrl)}&embed=1`;
}

function findExistingReviewHubTabId(threadRef: ScopedThreadRef, mrUrl: string): string | null {
  const targetMr = normalizeMrParam(mrUrl);
  const state = appAtomRegistry.get(previewStateAtom(scopedThreadKey(threadRef)));
  for (const session of Object.values(state.sessions)) {
    if (session.navStatus._tag === "Idle") continue;
    const parsed = URL.parse(session.navStatus.url);
    const param = parsed?.searchParams.get("mr");
    if (param && normalizeMrParam(param) === targetMr) {
      return session.tabId;
    }
  }
  return null;
}

function isLoopbackUrl(raw: string): boolean {
  const parsed = URL.parse(raw);
  if (parsed === null) return false;
  const host = parsed.hostname.toLowerCase();
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
}

function canOpenUrlExternally(environmentId: EnvironmentId, url: string): boolean {
  if (!isLoopbackUrl(url)) return true;
  const target = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(environmentId)?.target;
  return !tunnelsEnvironmentLoopback(target);
}

function openExternalUrl(url: string): void {
  const localApi = readLocalApi();
  if (localApi) {
    void localApi.shell.openExternal(url);
    return;
  }
  if (typeof window !== "undefined") {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}

async function openReviewKitInThread(input: {
  readonly threadRef: ScopedThreadRef;
  readonly lensEmbedBaseUrl: string;
  readonly mrUrl: string;
  readonly openPreview: Parameters<typeof openPreviewSession>[0]["openPreview"];
  readonly failureToast: { readonly title: string; readonly description: string };
}): Promise<void> {
  const existingTabId = findExistingReviewHubTabId(input.threadRef, input.mrUrl);
  if (existingTabId !== null) {
    useRightPanelStore.getState().openBrowser(input.threadRef, existingTabId);
    return;
  }
  const embedUrl = buildReviewHubEmbedUrl(input.lensEmbedBaseUrl, input.mrUrl);
  const result = await openPreviewSession({
    openPreview: input.openPreview,
    threadRef: input.threadRef,
    url: embedUrl,
  });
  if (result._tag === "Success") {
    useRightPanelStore.getState().openBrowser(input.threadRef, result.value.tabId);
    return;
  }
  if (canOpenUrlExternally(input.threadRef.environmentId, embedUrl)) {
    openExternalUrl(embedUrl);
    return;
  }
  toastManager.add({
    type: "error",
    title: input.failureToast.title,
    description: input.failureToast.description,
  });
}

function formatBadgeLabel(item: PullRequestReviewKitItem): string {
  const parts: Array<string> = [];
  if (item.round !== undefined && item.round > 0) {
    parts.push(`R${item.round}`);
  }
  if (item.findings !== undefined && item.findings > 0) {
    parts.push(`${item.findings} 发现`);
  }
  if (item.openAsks !== undefined && item.openAsks > 0) {
    parts.push(`${item.openAsks} 待答`);
  }
  if (parts.length === 0) {
    return "◈ 审码";
  }
  if (
    (item.findings === undefined || item.findings === 0) &&
    (item.openAsks === undefined || item.openAsks === 0) &&
    (item.blocking === undefined || item.blocking === 0) &&
    item.round !== undefined &&
    item.round > 0
  ) {
    return `◈ R${item.round} · 已校准`;
  }
  return `◈ ${parts.join(" · ")}`;
}

function formatActionLabel(item: PullRequestReviewKitItem, number?: number): string {
  const parts: Array<string> = [number !== undefined ? `增强审码 #${number}` : "增强审码"];
  if (item.round !== undefined && item.round > 0) {
    parts.push(`R${item.round}`);
  }
  if (item.openAsks !== undefined && item.openAsks > 0) {
    parts.push(`${item.openAsks} 待答`);
  } else if (item.findings !== undefined && item.findings > 0) {
    parts.push(`${item.findings} 发现`);
  }
  return `◈ ${parts.join(" · ")}`;
}

export function ReviewKitPullRequestBadge(props: {
  readonly environmentId: EnvironmentId;
  readonly url: string;
}) {
  const status = useReviewKitMrStatus(props.environmentId, props.url);
  if (!status.available || !status.item?.hasMetadata) {
    return null;
  }
  return (
    <span className="inline-flex shrink-0 items-center">
      <Badge variant="info" size="control">
        {formatBadgeLabel(status.item)}
      </Badge>
    </span>
  );
}

export function ReviewKitDiffHeaderEntry(props: {
  readonly threadRef: ScopedThreadRef | null;
  readonly visible: boolean;
}) {
  const gt = useGT();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const target = useQuietThreadShellSelector(props.threadRef, (shell) => {
    if (shell === null) return null;
    const linked = shell.linkedPullRequest;
    if (linked != null) {
      return { url: linked.url, number: linked.number };
    }
    const branchPr = shell.branchPullRequest;
    if (branchPr != null) {
      return { url: branchPr.url, number: branchPr.number };
    }
    const visiblePr = visibleThreadPullRequests(shell.pullRequests ?? [])[0];
    return visiblePr !== undefined ? { url: visiblePr.url, number: visiblePr.number } : null;
  });

  const status = useReviewKitMrStatus(
    props.threadRef?.environmentId ?? null,
    target?.url ?? null,
    props.visible && props.threadRef !== null && target !== null,
  );

  if (
    !props.visible ||
    props.threadRef === null ||
    target === null ||
    !status.available ||
    status.lensEmbedBaseUrl === null ||
    !status.item?.hasMetadata
  ) {
    return null;
  }

  const activeThreadRef = props.threadRef;
  const lensBase = status.lensEmbedBaseUrl;
  const mrUrl = target.url;

  return (
    <span className="inline-flex shrink-0 items-center">
      <Button
        variant="outline"
        size="xs"
        onClick={(event: MouseEvent<HTMLButtonElement>) => {
          const embedUrl = buildReviewHubEmbedUrl(lensBase, mrUrl);
          if (
            (event.metaKey || event.ctrlKey) &&
            canOpenUrlExternally(activeThreadRef.environmentId, embedUrl)
          ) {
            openExternalUrl(embedUrl);
            return;
          }
          void openReviewKitInThread({
            threadRef: activeThreadRef,
            lensEmbedBaseUrl: lensBase,
            mrUrl,
            openPreview,
            failureToast: {
              title: gt`Could not open Review Hub in-app`,
              description: gt`Preview tunnel is unavailable for this remote environment.`,
            },
          });
        }}
      >
        {formatActionLabel(status.item, target.number)}
      </Button>
    </span>
  );
}

export function ReviewKitDetailAction(props: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly url: string;
  readonly number: number;
  readonly threadRef: ScopedThreadRef | null;
}) {
  const gt = useGT();
  const navigate = useNavigate();
  const newThread = useNewThreadHandler();
  const openPreview = useAtomCommand(previewEnvironment.open, { reportFailure: false });
  const status = useReviewKitMrStatus(props.environmentId, props.url);
  const parsedLink = sourceControlClients.parseChangeRequestUrl(props.url)?.link ?? null;
  const linkedThreadsInput =
    parsedLink === null
      ? props.reference
      : { ...props.reference, ...normalizeThreadPullRequestKey(parsedLink) };
  const linkedThreadsQuery = useEnvironmentQuery(
    props.threadRef === null && status.available && status.item?.hasMetadata
      ? pullRequestEnvironment.linkedThreads({
          environmentId: props.environmentId,
          input: linkedThreadsInput,
        })
      : null,
  );

  if (!status.available || status.lensEmbedBaseUrl === null || !status.item?.hasMetadata) {
    return null;
  }

  const lensBase = status.lensEmbedBaseUrl;
  const mrUrl = props.url;

  return (
    <span className="inline-flex shrink-0 items-center">
      <Button
        variant="outline"
        size="xs"
        onClick={(event: MouseEvent<HTMLButtonElement>) => {
          const embedUrl = buildReviewHubEmbedUrl(lensBase, mrUrl);
          if (
            (event.metaKey || event.ctrlKey) &&
            canOpenUrlExternally(props.environmentId, embedUrl)
          ) {
            openExternalUrl(embedUrl);
            return;
          }
          const failureToast = {
            title: gt`Could not open Review Hub in-app`,
            description: gt`Preview tunnel is unavailable for this remote environment.`,
          };
          if (props.threadRef !== null) {
            void openReviewKitInThread({
              threadRef: props.threadRef,
              lensEmbedBaseUrl: lensBase,
              mrUrl,
              openPreview,
              failureToast,
            });
            return;
          }
          const linkedThread = linkedThreadsQuery.data?.threads.find(
            (thread) => thread.archivedAt === null,
          );
          if (linkedThread !== undefined) {
            const targetThreadRef = scopeThreadRef(props.environmentId, linkedThread.id);
            void navigate({
              to: "/$environmentId/$threadId",
              params: {
                environmentId: props.environmentId,
                threadId: linkedThread.id,
              },
            });
            void openReviewKitInThread({
              threadRef: targetThreadRef,
              lensEmbedBaseUrl: lensBase,
              mrUrl,
              openPreview,
              failureToast,
            });
            return;
          }
          void (async () => {
            const created = await newThread(
              scopeProjectRef(props.environmentId, props.reference.projectId),
            ).catch(() => null);
            if (created !== null) {
              await openReviewKitInThread({
                threadRef: scopeThreadRef(props.environmentId, created.threadId),
                lensEmbedBaseUrl: lensBase,
                mrUrl,
                openPreview,
                failureToast,
              });
              return;
            }
            if (canOpenUrlExternally(props.environmentId, embedUrl)) {
              openExternalUrl(embedUrl);
              return;
            }
            toastManager.add({
              type: "error",
              title: gt`Could not open Review Hub in-app`,
              description: gt`Unable to create a thread context for this project.`,
            });
          })();
        }}
      >
        {formatActionLabel(status.item)}
      </Button>
    </span>
  );
}
