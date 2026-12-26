import {
  type ChangeRequest,
  type ChangeRequestState,
  SourceControlProviderError,
  type SourceControlProviderInfo,
} from "@t3tools/contracts/sourceControl";
import {
  providerAuth,
  type SourceControlApiDiscoverySpec,
} from "@t3tools/source-control-core/server/discovery";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import { normalizeHost } from "@t3tools/source-control-core/server/pullRequestUtils";
import { parseGitRemoteHost } from "@t3tools/source-control-core/shared/definition";
import { isSshRemoteUrl } from "@t3tools/shared/sourceControl";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import {
  definition,
  GONGFENG_PUBLIC_HOST,
  isDefaultGongfengHost,
  parsePullRequestUrl,
} from "../shared/definition.ts";
import * as GongfengApi from "./GongfengApi.ts";
import * as GongfengCredentials from "./GongfengCredentials.ts";

const INSTALL_HINT =
  "Add a Tencent Gongfeng access token in Settings → Source control & issues, or set NIPCAT_GONGFENG_TOKEN / GONGFENG_TOKEN.";

const GongfengProjectRaw = Schema.Struct({
  id: Schema.optional(Schema.Number),
  path_with_namespace: Schema.optional(Schema.NullOr(Schema.String)),
  default_branch: Schema.optional(Schema.NullOr(Schema.String)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  http_url_to_repo: Schema.optional(Schema.NullOr(Schema.String)),
  ssh_url_to_repo: Schema.optional(Schema.NullOr(Schema.String)),
});

export const GongfengMergeRequestSummaryRaw = Schema.Struct({
  id: Schema.Number,
  iid: Schema.Number,
  title: Schema.String,
  state: Schema.String,
  source_branch: Schema.String,
  target_branch: Schema.String,
  source_commit: Schema.optional(Schema.NullOr(Schema.String)),
  target_commit: Schema.optional(Schema.NullOr(Schema.String)),
  base_commit: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  work_in_progress: Schema.optional(Schema.NullOr(Schema.Boolean)),
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  source_project_id: Schema.optional(Schema.NullOr(Schema.Number)),
  target_project_id: Schema.optional(Schema.NullOr(Schema.Number)),
});
export type GongfengMergeRequestSummaryRaw = typeof GongfengMergeRequestSummaryRaw.Type;

export function mapGongfengState(state: string): ChangeRequestState {
  const normalized = state.trim().toLowerCase();
  if (normalized === "merged") return "merged";
  if (normalized === "closed") return "closed";
  return "open";
}

export function isGongfengDraft(mr: {
  readonly title: string;
  readonly work_in_progress?: boolean | null | undefined;
  readonly draft?: boolean | null | undefined;
}): boolean {
  if (mr.work_in_progress === true || mr.draft === true) return true;
  return (
    /^(?:wip|draft)\s*[:\-–\]]/iu.test(mr.title.trim()) ||
    /^\[(?:wip|draft)\]/iu.test(mr.title.trim())
  );
}

export function parseGongfengDateTime(
  value: string | null | undefined,
): Option.Option<DateTime.Utc> {
  if (!value) return Option.none();
  const direct = DateTime.make(value);
  if (Option.isSome(direct)) return direct;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? Option.none() : DateTime.make(ms);
}

interface GongfengTarget {
  readonly host: string;
  readonly repository: string;
}

export function parseGongfengRemoteTarget(remoteUrl: string): GongfengTarget | null {
  const host = parseGitRemoteHost(remoteUrl)?.host;
  const repository = SourceControlProvider.repositoryPathFromRemoteUrl(remoteUrl);
  if (!host || !repository) return null;
  return { host: normalizeHost(host), repository };
}

function toChangeRequest(
  target: GongfengTarget,
  mr: GongfengMergeRequestSummaryRaw,
): ChangeRequest {
  const headSha = mr.source_commit?.trim() || mr.sha?.trim() || undefined;
  const draft = isGongfengDraft(mr);
  const crossRepository =
    mr.source_project_id != null &&
    mr.target_project_id != null &&
    mr.source_project_id !== mr.target_project_id;
  const owner = target.repository.split("/")[0] ?? null;
  return {
    provider: definition.kind,
    number: mr.iid,
    title: mr.title.trim() || `!${mr.iid}`,
    url:
      mr.web_url?.trim() || `https://${target.host}/${target.repository}/merge_requests/${mr.iid}`,
    baseRefName: mr.target_branch,
    headRefName: mr.source_branch,
    ...(headSha ? { headSha } : {}),
    state: mapGongfengState(mr.state),
    ...(draft ? { isDraft: true } : {}),
    closedAt: mr.closed_at ?? null,
    mergedAt: mr.merged_at ?? null,
    updatedAt: parseGongfengDateTime(mr.updated_at ?? mr.created_at),
    isCrossRepository: crossRepository,
    headRepositoryNameWithOwner: crossRepository ? null : target.repository,
    headRepositoryOwnerLogin: crossRepository ? null : owner,
  };
}

/** Probe `/api/v3/user` to check connectivity and authentication status for a Gongfeng host. */
export const checkAvailability = Effect.fn("GongfengSourceControlProvider.checkAvailability")(
  function* (host = GONGFENG_PUBLIC_HOST) {
    const api = yield* GongfengApi.GongfengApi;
    const normalized = normalizeHost(host);
    return yield* api.getCurrentUser(normalized).pipe(
      Effect.map((user) =>
        providerAuth({
          status: "authenticated",
          host: normalized,
          account: user.username,
        }),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          providerAuth({
            status: error.reason === "unauthenticated" ? "unauthenticated" : "unknown",
            host: normalized,
            detail: error.detail,
          }),
        ),
      ),
    );
  },
);

export const makeDiscovery = Effect.gen(function* () {
  const api = yield* GongfengApi.GongfengApi;
  const credentials = yield* GongfengCredentials.GongfengCredentials;
  return {
    type: "api",
    kind: definition.kind,
    label: definition.label,
    installHint: INSTALL_HINT,
    probeAuth: api.getCurrentUser(GONGFENG_PUBLIC_HOST).pipe(
      Effect.map((user) =>
        providerAuth({
          status: "authenticated",
          host: GONGFENG_PUBLIC_HOST,
          account: user.username,
        }),
      ),
      Effect.catch((error) =>
        Effect.succeed(
          providerAuth({
            status: error.reason === "unauthenticated" ? "unauthenticated" : "unknown",
            host: GONGFENG_PUBLIC_HOST,
            detail: error.detail,
          }),
        ),
      ),
    ),
    refineUnknownRemote: ({ context }) =>
      credentials.extraHosts.pipe(
        Effect.map((extraHosts): SourceControlProviderInfo | null => {
          const parsed = parseGitRemoteHost(context.remoteUrl);
          if (!parsed) return null;
          if (!extraHosts.has(parsed.host) && !extraHosts.has(parsed.hostname)) {
            return null;
          }
          return {
            kind: definition.kind,
            name: definition.label,
            baseUrl: `https://${parsed.host}`,
          };
        }),
      ),
  } satisfies SourceControlApiDiscoverySpec;
});

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* GongfengApi.GongfengApi;
  const credentials = yield* GongfengCredentials.GongfengCredentials;
  const host = yield* SourceControlHost.SourceControlHost;
  const fileSystem = yield* FileSystem.FileSystem;

  const providerError = (operation: string, cwd: string, detail: string, cause?: unknown) =>
    new SourceControlProviderError({
      provider: definition.kind,
      operation,
      cwd,
      detail,
      ...(cause === undefined ? {} : { cause }),
    });

  const resolveTarget = Effect.fn("GongfengSourceControlProvider.resolveTarget")(function* (
    operation: string,
    input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly repository?: string;
      readonly host?: string;
    },
  ): Effect.fn.Return<GongfengTarget, SourceControlProviderError> {
    if (input.repository !== undefined) {
      const remoteParsed = parseGongfengRemoteTarget(input.repository);
      if (remoteParsed !== null) return remoteParsed;
      const trimmed = input.repository
        .trim()
        .replace(/^\/+|\/+$/gu, "")
        .replace(/\.git$/iu, "");
      if (trimmed.includes("/")) {
        const remoteHost =
          input.host ??
          (input.context?.remoteUrl
            ? parseGitRemoteHost(input.context.remoteUrl)?.host
            : undefined) ??
          GONGFENG_PUBLIC_HOST;
        return { host: normalizeHost(remoteHost), repository: trimmed };
      }
      return yield* providerError(
        operation,
        input.cwd,
        "A Tencent Gongfeng repository must be named group/project or a remote URL.",
      );
    }

    const remoteUrl =
      input.context?.remoteUrl ??
      (yield* host.git.resolvePrimaryRemoteName(input.cwd).pipe(
        Effect.flatMap((remote) => host.git.readConfigValue(input.cwd, `remote.${remote}.url`)),
        Effect.mapError((cause) =>
          providerError(operation, input.cwd, "Could not read the Gongfeng git remote.", cause),
        ),
      ));
    const parsed = remoteUrl ? parseGongfengRemoteTarget(remoteUrl) : null;
    if (parsed !== null) {
      return {
        host: input.host ? normalizeHost(input.host) : parsed.host,
        repository: parsed.repository,
      };
    }
    return yield* providerError(
      operation,
      input.cwd,
      "No Tencent Gongfeng repository remote was found.",
    );
  });

  const getChangeRequestImpl = Effect.fn("GongfengSourceControlProvider.getChangeRequest")(
    function* (input: {
      readonly cwd: string;
      readonly context?: SourceControlProvider.SourceControlProviderContext;
      readonly reference: string;
    }): Effect.fn.Return<ChangeRequest, SourceControlProviderError> {
      const trimmed = input.reference.trim();
      const parsedUrl = parsePullRequestUrl(trimmed);
      const target = parsedUrl
        ? { host: parsedUrl.host, repository: parsedUrl.repository }
        : yield* resolveTarget("getChangeRequest", input);
      const iid = parsedUrl?.number ?? Number(/^[!#]?([1-9]\d*)$/u.exec(trimmed)?.[1]);
      if (!Number.isSafeInteger(iid) || iid <= 0) {
        return yield* providerError(
          "getChangeRequest",
          input.cwd,
          "A Tencent Gongfeng merge request reference must be a number or merge request URL.",
        );
      }
      const encoded = GongfengApi.encodeGongfengProjectPath(target.repository);
      const mr = yield* api
        .json(
          {
            host: target.host,
            operation: "getChangeRequest",
            path: `/projects/${encoded}/merge_request/iid/${iid}`,
          },
          GongfengMergeRequestSummaryRaw,
        )
        .pipe(
          Effect.mapError((cause) =>
            providerError("getChangeRequest", input.cwd, cause.detail, cause),
          ),
        );
      api.rememberMergeRequestGlobalId({
        host: target.host,
        repository: target.repository,
        iid: mr.iid,
        globalId: mr.id,
      });
      return toChangeRequest(target, mr);
    },
  );

  return SourceControlProvider.SourceControlProvider.of({
    kind: definition.kind,
    refineRepositoryIdentity: Effect.fn("GongfengSourceControlProvider.refineRepositoryIdentity")(
      function* ({ identity }) {
        const parsed = parseGitRemoteHost(identity.locator.remoteUrl);
        if (!parsed) return identity;
        if (isDefaultGongfengHost(parsed.hostname)) {
          return identity.provider === definition.kind
            ? identity
            : { ...identity, provider: definition.kind };
        }
        const extraHosts = yield* credentials.extraHosts;
        if (!extraHosts.has(parsed.host) && !extraHosts.has(parsed.hostname)) {
          return identity;
        }
        const repoPath = SourceControlProvider.repositoryPathFromRemoteUrl(
          identity.locator.remoteUrl,
        );
        return {
          ...identity,
          provider: definition.kind,
          ...(repoPath && !identity.webUrl ? { webUrl: `https://${parsed.host}/${repoPath}` } : {}),
        };
      },
    ),
    getChangeRequest: getChangeRequestImpl,
    listChangeRequests: Effect.fn("GongfengSourceControlProvider.listChangeRequests")(
      function* (input) {
        const target = yield* resolveTarget("listChangeRequests", input);
        const branch = SourceControlProvider.sourceBranch(input);
        const limit = input.limit ?? 20;
        const encoded = GongfengApi.encodeGongfengProjectPath(target.repository);
        const stateParam =
          input.state === "open"
            ? "opened"
            : input.state === "closed"
              ? "closed"
              : input.state === "merged"
                ? "merged"
                : "all";
        // Gongfeng v3 instances may ignore `source_branch` query filtering; filter client-side.
        const page = yield* api
          .pages(
            {
              host: target.host,
              operation: "listChangeRequests",
              path: `/projects/${encoded}/merge_requests`,
              query: {
                state: stateParam,
                order_by: "updated_at",
                sort: "desc",
              },
              perPage: 100,
              maxPages: 3,
            },
            GongfengMergeRequestSummaryRaw,
          )
          .pipe(
            Effect.mapError((cause) =>
              providerError("listChangeRequests", input.cwd, cause.detail, cause),
            ),
          );
        const matched: Array<ChangeRequest> = [];
        for (const mr of page.items) {
          api.rememberMergeRequestGlobalId({
            host: target.host,
            repository: target.repository,
            iid: mr.iid,
            globalId: mr.id,
          });
          if (mr.source_branch !== branch) continue;
          matched.push(toChangeRequest(target, mr));
          if (matched.length >= limit) break;
        }
        return matched;
      },
    ),
    createChangeRequest: Effect.fn("GongfengSourceControlProvider.createChangeRequest")(
      function* (input) {
        const target = yield* resolveTarget("createChangeRequest", {
          cwd: input.cwd,
          ...(input.context ? { context: input.context } : {}),
          ...(input.target?.repository ? { repository: input.target.repository } : {}),
        });
        const sourceBranchName = SourceControlProvider.sourceBranch(input);
        const targetBranchName = input.target?.refName ?? input.baseRefName;
        const description = yield* fileSystem
          .readFileString(input.bodyFile)
          .pipe(
            Effect.mapError((cause) =>
              providerError(
                "createChangeRequest",
                input.cwd,
                "Could not read the merge request description.",
                cause,
              ),
            ),
          );
        const encoded = GongfengApi.encodeGongfengProjectPath(target.repository);
        const created = yield* api
          .json(
            {
              host: target.host,
              operation: "createChangeRequest",
              method: "POST",
              path: `/projects/${encoded}/merge_requests`,
              body: {
                source_branch: sourceBranchName,
                target_branch: targetBranchName,
                title: input.title,
                ...(description.trim().length === 0 ? {} : { description }),
              },
            },
            GongfengMergeRequestSummaryRaw,
          )
          .pipe(
            Effect.mapError((cause) =>
              providerError("createChangeRequest", input.cwd, cause.detail, cause),
            ),
          );
        api.rememberMergeRequestGlobalId({
          host: target.host,
          repository: target.repository,
          iid: created.iid,
          globalId: created.id,
        });
        return toChangeRequest(target, created);
      },
    ),
    getRepositoryCloneUrls: Effect.fn("GongfengSourceControlProvider.getRepositoryCloneUrls")(
      function* (input) {
        const target = yield* resolveTarget("getRepositoryCloneUrls", input);
        const encoded = GongfengApi.encodeGongfengProjectPath(target.repository);
        const project = yield* api
          .json(
            {
              host: target.host,
              operation: "getRepositoryCloneUrls",
              path: `/projects/${encoded}`,
            },
            GongfengProjectRaw,
          )
          .pipe(
            Effect.mapError((cause) =>
              providerError(
                "getRepositoryCloneUrls",
                input.cwd,
                cause.reason === "not-found"
                  ? SourceControlProvider.repositoryNotFoundDetail(target.repository)
                  : cause.detail,
                cause,
              ),
            ),
          );
        const nameWithOwner = project.path_with_namespace?.trim() || target.repository;
        return {
          nameWithOwner,
          url: project.http_url_to_repo?.trim() || `https://${target.host}/${nameWithOwner}.git`,
          sshUrl: project.ssh_url_to_repo?.trim() || `git@${target.host}:${nameWithOwner}.git`,
        };
      },
    ),
    createRepository: Effect.fn("GongfengSourceControlProvider.createRepository")(
      function* (input) {
        return yield* providerError(
          "createRepository",
          input.cwd,
          "Creating repositories on Tencent Gongfeng via API is not supported.",
        );
      },
    ),
    getDefaultBranch: Effect.fn("GongfengSourceControlProvider.getDefaultBranch")(
      function* (input) {
        const target = yield* resolveTarget("getDefaultBranch", input);
        const encoded = GongfengApi.encodeGongfengProjectPath(target.repository);
        const project = yield* api
          .json(
            {
              host: target.host,
              operation: "getDefaultBranch",
              path: `/projects/${encoded}`,
            },
            GongfengProjectRaw,
          )
          .pipe(
            Effect.mapError((cause) =>
              providerError("getDefaultBranch", input.cwd, cause.detail, cause),
            ),
          );
        return project.default_branch?.trim() || null;
      },
    ),
    checkoutChangeRequest: Effect.fn("GongfengSourceControlProvider.checkoutChangeRequest")(
      function* (input) {
        const mr = yield* getChangeRequestImpl(input);
        const mrUrl = URL.parse(mr.url);
        const mrHost = mrUrl?.host ?? GONGFENG_PUBLIC_HOST;
        const target = yield* resolveTarget("checkoutChangeRequest", input);
        const git = host.git;
        yield* Effect.gen(function* () {
          const contextRemoteUrl = input.context?.remoteUrl ?? "";
          const remoteName =
            input.context !== undefined
              ? input.context.remoteName
              : yield* git.ensureRemote({
                  cwd: input.cwd,
                  preferredName: "origin",
                  url: isSshRemoteUrl(contextRemoteUrl)
                    ? `git@${mrHost}:${target.repository}.git`
                    : `https://${mrHost}/${target.repository}.git`,
                });
          const localBranch = mr.isCrossRepository
            ? `mr-${mr.number}/${mr.headRefName}`
            : mr.headRefName;
          const branches = yield* git.listLocalBranchNames(input.cwd);
          const remoteBranch = { cwd: input.cwd, remoteName, remoteBranch: mr.headRefName };
          if (mr.isCrossRepository) {
            yield* git.execute({
              operation: "GongfengSourceControlProvider.checkoutChangeRequest",
              cwd: input.cwd,
              args: [
                "fetch",
                remoteName,
                `refs/merge-requests/${mr.number}/head:refs/heads/${localBranch}`,
                ...(input.force === true ? ["--force"] : []),
              ],
            });
          } else if (input.force !== true && !branches.includes(localBranch)) {
            yield* git.fetchRemoteBranch({ ...remoteBranch, localBranch });
            yield* git.setBranchUpstream({ ...remoteBranch, branch: localBranch });
          } else {
            yield* git.fetchRemoteTrackingBranch(remoteBranch);
            if (input.force === true) {
              yield* git.execute({
                operation: "GongfengSourceControlProvider.checkoutChangeRequest",
                cwd: input.cwd,
                args: [
                  "checkout",
                  "--no-track",
                  "-B",
                  localBranch,
                  `refs/remotes/${remoteName}/${mr.headRefName}`,
                  "--",
                ],
              });
            }
            yield* git.setBranchUpstream({ ...remoteBranch, branch: localBranch });
          }
          yield* Effect.scoped(git.switchRef({ cwd: input.cwd, refName: localBranch }));
        }).pipe(
          Effect.mapError((cause) =>
            providerError(
              "checkoutChangeRequest",
              input.cwd,
              "Could not check out the Tencent Gongfeng merge request.",
              cause,
            ),
          ),
        );
      },
    ),
  });
});
