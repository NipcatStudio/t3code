import { TrimmedString } from "@t3tools/contracts/baseSchemas";
import { makeProviderSettingsSchema } from "@t3tools/contracts/settings";
import { SettingsSecretValue } from "@t3tools/contracts/settingsSecretValue";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import {
  buildCommitUrl,
  changeRequestUrlBelow,
  defineSourceControl,
  isChangeRequestInProjectRepository,
  isChangeRequestOnProjectHost,
  parseChangeRequestPath,
  parseCommitPath,
  parseIssuePath,
  projectChangeRequestHost,
  remoteWebOrigin,
  repositoryUrlFromPagePath,
} from "@t3tools/source-control-core/shared/definition";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { icon } from "./icon.ts";

export const GONGFENG_PUBLIC_HOST = "git.code.tencent.com";

const KIND = SourceControlProviderKind.make("gongfeng");

/** Matches both native Gongfeng `/group/project/merge_requests/123` and `/-/merge_requests/123`. */
const CHANGE_REQUEST_PATH =
  /^\/(?!groups\/)([^/]+(?:\/[^/]+)+?)(?:\/-)?\/merge_requests\/(\d+)(?:\/|$)/u;

/** Matches plain `/group/project/merge_requests/123` without `/-/`, which GitLab does not use. */
const PLAIN_CHANGE_REQUEST_PATH =
  /^\/(?!groups\/)([^/]+(?:\/(?!-(?:\/|$))[^/]+)+)\/merge_requests\/(\d+)(?:\/|$)/u;

const COMMIT_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+?)(?:\/-)?\/commit\/([0-9a-f]+)\/?$/iu;
const ISSUE_PATH = /^\/(?!groups\/)([^/]+(?:\/[^/]+)+?)(?:\/-)?\/issues\/(\d+)(?:\/|$)/u;
const REPOSITORY_PAGE_PATH =
  /^\/(?!groups\/)([^/]+(?:\/[^/]+)+?)(?:\/-)?\/(?:tree|blob|merge_requests|issues|commits?)\/[^/]/u;

export function normalizeGongfengHost(raw: string): string | null {
  const trimmed = raw.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  const candidate = trimmed.includes("://") ? trimmed : `https://${trimmed}`;
  const parsed = URL.parse(candidate);
  if (parsed === null || (parsed.protocol !== "https:" && parsed.protocol !== "http:")) {
    return null;
  }
  return parsed.host.toLowerCase() || null;
}

export function isDefaultGongfengHost(hostOrHostname: string): boolean {
  const normalized = hostOrHostname.trim().toLowerCase().split(":")[0] ?? "";
  return (
    normalized === GONGFENG_PUBLIC_HOST ||
    normalized.endsWith(".code.tencent.com") ||
    normalized === "git.woa.com"
  );
}

function isGitLabNamedHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "gitlab.com" || lower.split(".").includes("gitlab");
}

export function parseExtraHosts(raw: string | undefined): ReadonlySet<string> {
  const hosts = new Set<string>();
  if (!raw) return hosts;
  for (const part of raw.split(/[\s,;]+/u)) {
    const normalized = normalizeGongfengHost(part);
    if (normalized !== null) {
      hosts.add(normalized);
      const hostname = normalized.split(":")[0];
      if (hostname) hosts.add(hostname);
    }
  }
  return hosts;
}

export function parseGongfengChangeRequestUrl(url: URL) {
  const hostname = url.hostname.toLowerCase();
  if (isDefaultGongfengHost(hostname)) {
    return parseChangeRequestPath(url, CHANGE_REQUEST_PATH);
  }
  if (isGitLabNamedHost(hostname)) {
    return null;
  }
  // On self-hosted non-GitLab domains, claim `/merge_requests/:iid` without `/-/`,
  // leaving `/-/merge_requests/:iid` to GitLab unless the host is a known Gongfeng domain.
  if (url.pathname.includes("/-/merge_requests/")) {
    return null;
  }
  return parseChangeRequestPath(url, PLAIN_CHANGE_REQUEST_PATH);
}

export function parsePullRequestUrl(value: string) {
  const url = URL.parse(value.trim());
  return url === null ? null : parseGongfengChangeRequestUrl(url);
}

export const settings = makeProviderSettingsSchema(
  {
    token: SettingsSecretValue.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Access token",
        description:
          "Paste a private token or prefix an OAuth token with oauth2:. This overrides NIPCAT_GONGFENG_TOKEN and GONGFENG_TOKEN.",
        providerSettingsForm: {
          control: "password",
          descriptionLink: {
            label: "Open Gongfeng token settings",
            href: "https://git.code.tencent.com/profile/account",
          },
        },
      }),
    ),
    extraHosts: TrimmedString.pipe(
      Schema.withDecodingDefault(Effect.succeed("")),
      Schema.annotateKey({
        title: "Additional hosts",
        description:
          "Optional comma-separated self-hosted Gongfeng hostnames in addition to git.code.tencent.com.",
        providerSettingsForm: { placeholder: "git.example.com" },
      }),
    ),
  },
  { order: ["token", "extraHosts"] },
);
export type GongfengSettings = typeof settings.Type;

export const definition = defineSourceControl({
  kind: KIND,
  label: "Tencent Gongfeng",
  pickerLabel: "Tencent Gongfeng",
  icon,
  searchKeywords: ["gongfeng", "tencent", "code.tencent.com", "git.woa.com", "gitlab v3"],
  changeRequest: {
    shortLabel: "MR",
    shortLabelWithArticle: "an MR",
    singular: "merge request",
    plural: "merge requests",
  },
  repositoryPathHint: "group/project",
  publicHost: GONGFENG_PUBLIC_HOST,
  publishDescription: GONGFENG_PUBLIC_HOST,
  publishHost: (signedInHost) => signedInHost ?? GONGFENG_PUBLIC_HOST,
  newRepositoryOwner: (account) => (account ? { owner: account } : null),
  defaultCloneTransport: "https",
  changeRequestUrl: ({ host, repository, number, remoteUrl, webUrl }) =>
    webUrl
      ? changeRequestUrlBelow(webUrl, `merge_requests/${number}`)
      : `${remoteWebOrigin(host, remoteUrl)}/${repository}/merge_requests/${number}`,
  parseChangeRequestUrl: parseGongfengChangeRequestUrl,
  parseIssueUrl: (url, known) =>
    known || isDefaultGongfengHost(url.hostname) ? parseIssuePath(url, ISSUE_PATH) : null,
  commitUrl: (input) => buildCommitUrl(input, "commit"),
  parseCommitUrl: (url, known) =>
    known || isDefaultGongfengHost(url.hostname) ? parseCommitPath(url, COMMIT_PATH) : null,
  repositoryUrlFromPage: (url, known) =>
    known || isDefaultGongfengHost(url.hostname)
      ? repositoryUrlFromPagePath(url, REPOSITORY_PAGE_PATH)
      : null,
  changeRequestUrlFromReferenceAutolink: (url) =>
    parseGongfengChangeRequestUrl(url) !== null ? url.toString() : null,
  changeRequestActions: new Set(["merge", "close", "reopen"] as const),
  checkoutCommand: ({ number, repositoryUrl }) =>
    repositoryUrl
      ? `git fetch '${repositoryUrl}' refs/merge-requests/${number}/head && git checkout -B mr/${number} FETCH_HEAD`
      : null,
  authorProfileUrl: ({ login }, repositoryUrl) => {
    const parsed = URL.parse(repositoryUrl);
    return parsed === null
      ? null
      : new URL(`/${encodeURIComponent(login)}`, parsed.origin).toString();
  },
  githubEmoji: true,
  reviewSummaryRequired: () => false,
  omitsReviewVerdicts: true,
  checkoutCommandArgument: () => null,
  isChangeRequestReference: (url) => parsePullRequestUrl(url) !== null,
  checkoutChangeRequestHost: () => null,
  changeRequestHeadRef: (number) => `refs/merge-requests/${number}/head`,
  recognizeRemote: ({ host, hostname }) =>
    isDefaultGongfengHost(hostname)
      ? {
          kind: KIND,
          name: "Tencent Gongfeng",
          baseUrl: `https://${host}`,
        }
      : null,
  isChangeRequestInRepository: (identity, link) =>
    isChangeRequestInProjectRepository(projectChangeRequestHost(identity, KIND), identity, link),
  canReadChangeRequestOnHost: (identity, link) =>
    isChangeRequestOnProjectHost(projectChangeRequestHost(identity, KIND), identity, link),
  settings,
});
