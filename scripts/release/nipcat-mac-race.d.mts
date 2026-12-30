import type { RouteRequest } from "./nipcat-mac-runner-route.mjs";

export interface MacAssetNames {
  dmg: string;
  zip: string;
  dmgBlockmap: string;
  zipBlockmap: string;
  latestMac: string;
  nonManifest: Array<string>;
  all: Array<string>;
  winExe: string;
}

export interface ReleaseAssetLike {
  id?: number;
  name: string;
  size: number;
  state: string;
  digest: string | null;
  updated_at?: string;
}

export interface ReleaseSnapshot {
  id: number;
  tag_name: string;
  draft: boolean;
  body: string;
  assets: Array<ReleaseAssetLike>;
  files: Array<string>;
  nonManifestReady: boolean;
  macNonManifestDigestsPresent: boolean;
  macManifestConsistent: boolean;
  assetsReady: boolean;
  hasUploadedNonSums: boolean;
  allDigestsPresent: boolean;
  expectedSums: string | null;
  allSumsAssets: Array<ReleaseAssetLike>;
  uploadedSumsAsset: ReleaseAssetLike | undefined;
  sumsAsset: ReleaseAssetLike | undefined;
  hasInvalidSumsAsset: boolean;
  hasPrematureLatestMac: boolean;
  hasMismatchedLatestMac: boolean;
  hasInvalidLatestMac: boolean;
  sumsReady: boolean;
  sumsConverged: boolean;
  expectedBody: string;
  notesReady: boolean;
  ready: boolean;
}

export type ReleaseApiClient = ((
  path: string,
  method?: string,
  data?: unknown,
  contentType?: string,
) => Promise<any>) & {
  assetText?: (asset: any) => Promise<string>;
};

export function macAssetNames(tag: string): MacAssetNames;

export function updateDownloadBlock(
  body: string,
  files: ReadonlyArray<string>,
  tag: string,
): string;

export function buildSha256Sums(assets: ReadonlyArray<ReleaseAssetLike>): string | null;

export function validateLatestMacManifest(
  rawText: string,
  tag: string,
  metaByName: ReadonlyMap<string, { sha512: string; size: number }>,
): void;

export function computeMacNonManifestSetHash(
  digestByName: ReadonlyMap<string, string>,
  names: MacAssetNames,
): string | null;

export function stampLatestMacManifest(rawText: string, setHash: string): string;

export function parseLatestMacSetHash(rawText: string | null | undefined): string | null;

export function stampDirectoryLatestMac(options: {
  tag: string;
  directory?: string | undefined;
}): Promise<string>;

export function readRelease(client: ReleaseApiClient, tag: string): Promise<ReleaseSnapshot>;

export function finalizeReleaseSnapshot(options: {
  tag: string;
  token?: string | undefined;
  client?: ReleaseApiClient | undefined;
  request?: RouteRequest | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  digestRetries?: number | undefined;
  digestRetryMs?: number | undefined;
  maxRounds?: number | undefined;
  sumsStarterGraceMs?: number | undefined;
  requireMacReady?: boolean | undefined;
}): Promise<{ changed: boolean; release: ReleaseSnapshot }>;

export function finalizeRelease(options: {
  tag: string;
  token?: string | undefined;
  client?: ReleaseApiClient | undefined;
  request?: RouteRequest | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  digestRetries?: number | undefined;
  digestRetryMs?: number | undefined;
  maxRounds?: number | undefined;
  sumsStarterGraceMs?: number | undefined;
  requireMacReady?: boolean | undefined;
}): Promise<boolean>;

export function checkReleaseReady(options: {
  tag: string;
  token?: string | undefined;
  isCheck?: boolean | undefined;
  request?: RouteRequest | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  digestRetries?: number | undefined;
  digestRetryMs?: number | undefined;
}): Promise<boolean>;

export function publish(options: {
  tag: string;
  token?: string | undefined;
  directory?: string | undefined;
  request?: RouteRequest | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  quiescenceAgeMs?: number | undefined;
  starterStaleMs?: number | undefined;
  waitMs?: number | undefined;
  maxQuiescencePolls?: number | undefined;
  maxTotalPolls?: number | undefined;
  maxCycles?: number | undefined;
  digestRetries?: number | undefined;
  digestRetryMs?: number | undefined;
}): Promise<boolean>;

export function cancelPeer(options: {
  tag: string;
  builderRepo?: string | undefined;
  isPublic: boolean;
  token?: string | undefined;
  request?: RouteRequest | undefined;
}): Promise<void>;

export function lostQueue(job: {
  conclusion?: string | null;
  runner_name?: string | null;
  steps?: ReadonlyArray<unknown>;
  created_at: string;
  completed_at: string;
}): boolean;

export function watchPrivate(options: {
  tag: string;
  token?: string | undefined;
  builderRepo: string | undefined;
  builderToken: string | undefined;
  commitSha: string;
  requestId?: string | undefined;
  sourceRunId?: string | undefined;
  request?: RouteRequest | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
  now?: (() => number) | undefined;
  pollMs?: number | undefined;
  appearGraceMs?: number | undefined;
  maxWaitMs?: number | undefined;
}): Promise<{ fallbackCloud: boolean; reason: string; redispatched: boolean }>;

export function reconcile(options: {
  tag: string;
  attempt: number;
  skip: boolean;
  route: string;
  result: string;
  runId: string;
  runAttempt: string;
  requestId?: string | undefined;
  token?: string | undefined;
  builderRepo?: string | undefined;
  builderToken?: string | undefined;
  request?: RouteRequest | undefined;
  pause?: ((ms: number) => Promise<void>) | undefined;
}): Promise<string | undefined>;
