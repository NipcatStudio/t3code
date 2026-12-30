import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  TrimmedNonEmptyString,
} from "@t3tools/contracts/baseSchemas";
import type {
  PullRequestActor,
  PullRequestCapabilities,
  PullRequestComment,
  PullRequestDiffSide,
  PullRequestLabel,
  PullRequestMergeability,
  PullRequestOverviewThread,
  PullRequestReviewThread,
  PullRequestThreadComment,
  PullRequestViewerPermissions,
} from "@t3tools/contracts/pullRequest";
import { quoteGitPatchPath } from "@t3tools/shared/gitPatchPath";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestActivity,
  type ProviderChangeRequestDetail,
  type ProviderDiffFileContents,
  type ProviderDiffSlice,
  type ProviderRepositoryRef,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import { toIsoUtc } from "@t3tools/source-control-core/server/pullRequestUtils";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { definition } from "../shared/definition.ts";
import * as GongfengApi from "./GongfengApi.ts";
import { GONGFENG_TOKEN_HINT } from "./GongfengCredentials.ts";
import { isGongfengDraft, mapGongfengState } from "./GongfengSourceControlProvider.ts";

export const threadCapabilities = {
  reply: true,
  resolve: false,
} as const;

const CAPABILITIES: PullRequestCapabilities = {
  diff: true,
  comment: true,
  actions: [...definition.changeRequestActions],
  mergeMethods: ["merge"],
  search: true,
  review: {
    inlineComment: true,
    reply: threadCapabilities.reply,
    resolve: threadCapabilities.resolve,
    verdicts: ["comment"],
  },
  reviewers: {
    request: false,
    listCandidates: false,
  },
  viewedFiles: "environment",
};

const MAX_VIRTUAL_REPLY_HOPS = 16;
const VIRTUAL_REPLY_RX = /^>\s*Replying to note #([A-Za-z0-9_-]{1,128})(?:\r?\n){1,2}/iu;
const EPOCH_ISO = IsoDateTime.make("1970-01-01T00:00:00.000Z");

const GongfengActorRaw = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Number)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
});
type GongfengActorRaw = typeof GongfengActorRaw.Type;

const GongfengReviewerRaw = Schema.Struct({
  id: Schema.optional(Schema.NullOr(Schema.Number)),
  username: Schema.optional(Schema.NullOr(Schema.String)),
  name: Schema.optional(Schema.NullOr(Schema.String)),
  avatar_url: Schema.optional(Schema.NullOr(Schema.String)),
  reviewer: Schema.optional(Schema.NullOr(GongfengActorRaw)),
});
type GongfengReviewerRaw = typeof GongfengReviewerRaw.Type;

const lineStats = {
  additions: Schema.optional(Schema.NullOr(NonNegativeInt)),
  deletions: Schema.optional(Schema.NullOr(NonNegativeInt)),
};

const GongfengMergeRequestRaw = Schema.Struct({
  id: Schema.Number,
  iid: Schema.Number,
  title: Schema.String,
  description: Schema.optional(Schema.NullOr(Schema.String)),
  state: Schema.String,
  source_branch: Schema.String,
  target_branch: Schema.String,
  source_commit: Schema.optional(Schema.NullOr(Schema.String)),
  target_commit: Schema.optional(Schema.NullOr(Schema.String)),
  base_commit: Schema.optional(Schema.NullOr(Schema.String)),
  sha: Schema.optional(Schema.NullOr(Schema.String)),
  merge_commit_sha: Schema.optional(Schema.NullOr(Schema.String)),
  merge_status: Schema.optional(Schema.NullOr(Schema.String)),
  work_in_progress: Schema.optional(Schema.NullOr(Schema.Boolean)),
  draft: Schema.optional(Schema.NullOr(Schema.Boolean)),
  web_url: Schema.optional(Schema.NullOr(Schema.String)),
  created_at: Schema.optional(Schema.NullOr(Schema.String)),
  updated_at: Schema.optional(Schema.NullOr(Schema.String)),
  merged_at: Schema.optional(Schema.NullOr(Schema.String)),
  closed_at: Schema.optional(Schema.NullOr(Schema.String)),
  author: Schema.optional(Schema.NullOr(GongfengActorRaw)),
  assignee: Schema.optional(Schema.NullOr(GongfengActorRaw)),
  assignees: Schema.optional(Schema.NullOr(Schema.Array(GongfengActorRaw))),
  reviewers: Schema.optional(Schema.NullOr(Schema.Array(GongfengReviewerRaw))),
  labels: Schema.optional(Schema.NullOr(Schema.Array(Schema.Unknown))),
  ...lineStats,
  changes_count: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
  source_project_id: Schema.optional(Schema.NullOr(Schema.Number)),
  target_project_id: Schema.optional(Schema.NullOr(Schema.Number)),
});
type GongfengMergeRequestRaw = typeof GongfengMergeRequestRaw.Type;

// Gongfeng v3 sends decimal modes (33188), while Git-style responses use octal strings ("100644").
const fileMode = Schema.optional(Schema.NullOr(Schema.Union([NonNegativeInt, Schema.String])));
const GongfengChangeEntryRaw = Schema.Struct({
  old_path: Schema.optional(Schema.NullOr(Schema.String)),
  new_path: Schema.optional(Schema.NullOr(Schema.String)),
  a_mode: fileMode,
  b_mode: fileMode,
  ...lineStats,
  is_too_large: Schema.optional(Schema.NullOr(Schema.Boolean)),
  is_collapse: Schema.optional(Schema.NullOr(Schema.Boolean)),
  new_file: Schema.optional(Schema.NullOr(Schema.Boolean)),
  renamed_file: Schema.optional(Schema.NullOr(Schema.Boolean)),
  deleted_file: Schema.optional(Schema.NullOr(Schema.Boolean)),
  diff: Schema.optional(Schema.NullOr(Schema.String)),
});
type GongfengChangeEntryRaw = typeof GongfengChangeEntryRaw.Type;

const GongfengChangesResponseRaw = Schema.Struct({
  changes: Schema.optional(Schema.NullOr(Schema.Array(GongfengChangeEntryRaw))),
  files: Schema.optional(Schema.NullOr(Schema.Array(GongfengChangeEntryRaw))),
  over_flow: Schema.optional(Schema.NullOr(Schema.Boolean)),
  overflow: Schema.optional(Schema.NullOr(Schema.Boolean)),
  compare_timeout: Schema.optional(Schema.NullOr(Schema.Boolean)),
  files_total: Schema.optional(Schema.NullOr(NonNegativeInt)),
  ...lineStats,
});

function changeFiles(doc: typeof GongfengChangesResponseRaw.Type | null) {
  return doc?.files ?? doc?.changes ?? [];
}

const GongfengRepositoryFileRaw = Schema.Struct({
  file_name: Schema.optional(Schema.NullOr(Schema.String)),
  file_path: Schema.optional(Schema.NullOr(Schema.String)),
  encoding: Schema.optional(Schema.NullOr(Schema.String)),
  content: Schema.String,
});

export interface GongfengRawNote {
  readonly id: string | number;
  readonly body?: string | null | undefined;
  readonly note?: string | null | undefined;
  readonly author?: GongfengActorRaw | null | undefined;
  readonly created_at?: string | null | undefined;
  readonly updated_at?: string | null | undefined;
  readonly system?: boolean | null | undefined;
  readonly parent_id?: string | number | null | undefined;
  readonly file_path?: string | null | undefined;
  readonly path?: string | null | undefined;
  readonly line_code?: string | null | undefined;
  readonly line?: number | string | null | undefined;
  readonly line_type?: string | null | undefined;
  readonly outdated?: boolean | null | undefined;
  readonly comments?: ReadonlyArray<GongfengRawNote> | null | undefined;
}

const GongfengRawNoteSchema: Schema.Codec<GongfengRawNote> = Schema.suspend(() =>
  Schema.Struct({
    id: Schema.Union([Schema.String, Schema.Number]),
    body: Schema.optional(Schema.NullOr(Schema.String)),
    note: Schema.optional(Schema.NullOr(Schema.String)),
    author: Schema.optional(Schema.NullOr(GongfengActorRaw)),
    created_at: Schema.optional(Schema.NullOr(Schema.String)),
    updated_at: Schema.optional(Schema.NullOr(Schema.String)),
    system: Schema.optional(Schema.NullOr(Schema.Boolean)),
    parent_id: Schema.optional(Schema.NullOr(Schema.Union([Schema.String, Schema.Number]))),
    file_path: Schema.optional(Schema.NullOr(Schema.String)),
    path: Schema.optional(Schema.NullOr(Schema.String)),
    line_code: Schema.optional(Schema.NullOr(Schema.String)),
    line: Schema.optional(Schema.NullOr(Schema.Union([Schema.Number, Schema.String]))),
    line_type: Schema.optional(Schema.NullOr(Schema.String)),
    outdated: Schema.optional(Schema.NullOr(Schema.Boolean)),
    comments: Schema.optional(Schema.NullOr(Schema.Array(GongfengRawNoteSchema))),
  }),
);

export interface GongfengVirtualThread {
  readonly id: string;
  readonly notes: ReadonlyArray<GongfengRawNote>;
}

function safeIso(value: string | null | undefined): IsoDateTime {
  if (!value) return EPOCH_ISO;
  const iso = toIsoUtc(value);
  const direct = DateTime.make(iso);
  if (Option.isSome(direct)) {
    return IsoDateTime.make(DateTime.formatIso(direct.value));
  }
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return EPOCH_ISO;
  return Option.match(DateTime.make(ms), {
    onNone: () => EPOCH_ISO,
    onSome: (dt) => IsoDateTime.make(DateTime.formatIso(dt)),
  });
}

function toActor(raw: GongfengActorRaw | null | undefined): PullRequestActor | null {
  if (!raw) return null;
  const login = raw.username?.trim() || raw.name?.trim();
  if (!login) return null;
  return {
    login: TrimmedNonEmptyString.make(login),
    name: raw.name?.trim() || null,
    avatarUrl: raw.avatar_url?.trim() || null,
  };
}

function extractReviewers(mr: GongfengMergeRequestRaw): ReadonlyArray<PullRequestActor> {
  const seen = new Set<string>();
  const result: Array<PullRequestActor> = [];
  const push = (raw: GongfengActorRaw | null | undefined) => {
    const actor = toActor(raw);
    if (!actor) return;
    const key = actor.login.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    result.push(actor);
  };
  for (const entry of mr.reviewers ?? []) {
    push(entry.reviewer ?? entry);
  }
  push(mr.assignee);
  for (const assignee of mr.assignees ?? []) {
    push(assignee);
  }
  return result;
}

function extractLabels(
  raw: ReadonlyArray<unknown> | null | undefined,
): ReadonlyArray<PullRequestLabel> {
  const labels: Array<PullRequestLabel> = [];
  for (const entry of raw ?? []) {
    if (typeof entry === "string") {
      const name = entry.trim();
      if (name.length > 0) {
        labels.push({ name: TrimmedNonEmptyString.make(name), color: null });
      }
    } else if (
      entry &&
      typeof entry === "object" &&
      "name" in entry &&
      typeof entry.name === "string"
    ) {
      const name = entry.name.trim();
      if (name.length > 0) {
        const color =
          "color" in entry && typeof entry.color === "string" ? entry.color.trim() || null : null;
        const description =
          "description" in entry && typeof entry.description === "string"
            ? entry.description.trim() || null
            : null;
        labels.push({ name: TrimmedNonEmptyString.make(name), color, description });
      }
    }
  }
  return labels;
}

function mapMergeability(status: string | null | undefined): PullRequestMergeability {
  const normalized = status?.trim().toLowerCase() ?? "";
  if (normalized === "can_be_merged" || normalized === "mergeable") return "mergeable";
  if (
    normalized === "cannot_be_merged" ||
    normalized === "cannot_be_merged_recheck" ||
    normalized === "conflicting"
  ) {
    return "conflicting";
  }
  return "unknown";
}

function toProviderChangeRequest(
  input: Pick<ProviderRepositoryRef, "host" | "repository">,
  mr: GongfengMergeRequestRaw,
): ProviderChangeRequest {
  const reviewers = extractReviewers(mr);
  const createdAt = safeIso(mr.created_at ?? mr.updated_at);
  const updatedAt = safeIso(mr.updated_at ?? mr.created_at);
  return {
    number: mr.iid,
    title: mr.title.trim() || `!${mr.iid}`,
    url: mr.web_url?.trim() || `https://${input.host}/${input.repository}/merge_requests/${mr.iid}`,
    author: toActor(mr.author),
    headBranch: mr.source_branch,
    baseBranch: mr.target_branch,
    state: mapGongfengState(mr.state),
    isDraft: isGongfengDraft(mr),
    mergeability: mapMergeability(mr.merge_status),
    additions: mr.additions ?? 0,
    deletions: mr.deletions ?? 0,
    createdAt,
    closedAt: mr.closed_at ? safeIso(mr.closed_at) : null,
    mergedAt: mr.merged_at ? safeIso(mr.merged_at) : null,
    updatedAt,
    reviewRequestLogins: reviewers.map((actor) => actor.login),
    labels: extractLabels(mr.labels),
  };
}

function gitMode(value: GongfengChangeEntryRaw["a_mode"]) {
  const mode = typeof value === "string" ? value.trim() : value;
  if (typeof mode === "string" && /^[0-7]{6}$/u.test(mode)) return mode;
  const number = Number(mode);
  return Number.isSafeInteger(number) && number > 0 ? number.toString(8) : null;
}

function changePaths(entry: GongfengChangeEntryRaw) {
  const before = entry.old_path === "/dev/null" ? null : entry.old_path;
  const after = entry.new_path === "/dev/null" ? null : entry.new_path;
  const added = entry.new_file || entry.old_path === "/dev/null";
  const deleted = entry.deleted_file || entry.new_path === "/dev/null";
  const path = (deleted ? before : after) || before || after;
  if (!path) return null;
  return {
    path,
    oldPath: added ? path : before || path,
    newPath: deleted ? path : after || path,
    added,
    deleted,
  };
}

function changeStats(entry: GongfengChangeEntryRaw) {
  if (entry.additions != null && entry.deletions != null) {
    return { additions: entry.additions, deletions: entry.deletions };
  }
  let additions = 0;
  let deletions = 0;
  let inHunk = false;
  for (const line of (entry.diff ?? "").split("\n")) {
    if (line.startsWith("@@ ")) inHunk = true;
    if (!inHunk) continue;
    if (line.startsWith("+")) additions++;
    if (line.startsWith("-")) deletions++;
  }
  return { additions: entry.additions ?? additions, deletions: entry.deletions ?? deletions };
}

function omitted(entry: GongfengChangeEntryRaw) {
  return Boolean(
    entry.is_too_large ||
    entry.is_collapse ||
    (!entry.diff && (entry.additions || entry.deletions)),
  );
}

export function buildGongfengUnifiedPatch(entries: ReadonlyArray<GongfengChangeEntryRaw>): string {
  const chunks: Array<string> = [];
  for (const entry of entries) {
    const paths = changePaths(entry);
    if (!paths) continue;
    const { oldPath, newPath, added, deleted } = paths;
    const rawDiff = (entry.diff ?? "").replace(/\r\n/gu, "\n");
    if (rawDiff.startsWith("diff --git ")) {
      chunks.push(rawDiff.endsWith("\n") ? rawDiff : `${rawDiff}\n`);
      continue;
    }
    const from = quoteGitPatchPath(`a/${oldPath}`);
    const to = quoteGitPatchPath(`b/${newPath}`);
    const lines = [`diff --git ${from} ${to}`];
    const before = gitMode(entry.a_mode);
    const after = gitMode(entry.b_mode);
    if (added) {
      lines.push(`new file mode ${after ?? "100644"}`);
    } else if (deleted) {
      lines.push(`deleted file mode ${before ?? "100644"}`);
    } else {
      if (before && after && before !== after) {
        lines.push(`old mode ${before}`, `new mode ${after}`);
      }
      if (entry.renamed_file) {
        // Pierre uses this header to distinguish a pure rename from a rename with edits.
        lines.push(
          `similarity index ${rawDiff || omitted(entry) ? 0 : 100}%`,
          `rename from ${quoteGitPatchPath(oldPath)}`,
          `rename to ${quoteGitPatchPath(newPath)}`,
        );
      }
    }
    if (rawDiff && !rawDiff.startsWith("--- ") && !rawDiff.startsWith("Binary files ")) {
      lines.push(`--- ${added ? "/dev/null" : from}`);
      lines.push(`+++ ${deleted ? "/dev/null" : to}`);
    }
    if (rawDiff) lines.push(rawDiff.replace(/\n$/u, ""));
    chunks.push(`${lines.join("\n")}\n`);
  }
  return chunks.join("");
}

/**
 * Port of `gongfeng_threads`:
 * - Flattens nested `comments[]` and filters out `system` notes;
 * - Preserves native `parent_id` and container relationships;
 * - Stitches top-level fallback replies (`> Replying to note #<id>`) with <= 16-hop cycle protection.
 */
export function gongfengThreads(
  rows: ReadonlyArray<GongfengRawNote>,
): ReadonlyArray<GongfengVirtualThread> {
  const notes = new Map<string, GongfengRawNote>();
  const parents = new Map<string, string>();
  const children = new Map<string, Array<string>>();

  const queue: Array<readonly [GongfengRawNote, string | null]> = rows.map((row) => [row, null]);
  while (queue.length > 0) {
    const [note, container] = queue.shift()!;
    if (note.system) continue;
    const key = String(note.id).trim();
    if (!key) continue;
    const rawParent = Number(note.parent_id) === 0 ? container : (note.parent_id ?? container);
    if (rawParent !== null && rawParent !== undefined && String(rawParent).trim() !== "") {
      parents.set(key, String(rawParent).trim());
    }
    const { comments: nested, ...stripped } = note;
    notes.set(key, stripped);
    for (const child of nested ?? []) {
      queue.push([child, key]);
    }
  }

  // Virtual thread stitching for top-level replies (`> Replying to note #<id>`).
  for (const [key, note] of notes.entries()) {
    if (parents.has(key)) continue;
    const body = (note.body ?? note.note ?? "").replace(/\r\n/gu, "\n");
    const match = VIRTUAL_REPLY_RX.exec(body);
    const target = match?.[1]?.trim();
    if (!target || target === key || !notes.has(target)) continue;

    // Walk ancestor chain up to MAX_VIRTUAL_REPLY_HOPS (16) and reject cycles or overly deep chains.
    let current = target;
    const seen = new Set<string>([key]);
    let hops = 0;
    let cyclic = false;
    while (parents.has(current)) {
      if (hops >= MAX_VIRTUAL_REPLY_HOPS) {
        cyclic = true;
        break;
      }
      if (seen.has(current)) {
        cyclic = true;
        break;
      }
      seen.add(current);
      const next = parents.get(current)!;
      if (!notes.has(next)) break;
      current = next;
      hops += 1;
    }
    if (cyclic || seen.has(current)) continue;
    parents.set(key, target);
  }

  for (const [key, parent] of parents.entries()) {
    const list = children.get(parent);
    if (list) list.push(key);
    else children.set(parent, [key]);
  }

  const threads: Array<GongfengVirtualThread> = [];
  for (const [key, rootNote] of notes.entries()) {
    if (notes.has(parents.get(key) ?? "")) continue;
    const group: Array<GongfengRawNote> = [rootNote];
    const seenGroup = new Set<string>([key]);
    for (let index = 0; index < group.length; index++) {
      const member = group[index]!;
      const memberKey = String(member.id).trim();
      for (const childKey of children.get(memberKey) ?? []) {
        if (!seenGroup.has(childKey)) {
          const child = notes.get(childKey);
          if (child) {
            seenGroup.add(childKey);
            group.push(child);
          }
        }
      }
    }
    threads.push({ id: key, notes: group });
  }
  return threads;
}

function parseLineAnchor(note: GongfengRawNote): {
  readonly path: string;
  readonly line: typeof PositiveInt.Type | null;
  readonly side: PullRequestDiffSide;
} | null {
  const filePath = (note.file_path ?? note.path ?? "").trim();
  if (!filePath) return null;

  let side: PullRequestDiffSide = note.line_type === "old" ? "left" : "right";
  let lineNum: number | null = null;

  if (note.line !== null && note.line !== undefined) {
    const parsed = Number(note.line);
    if (Number.isSafeInteger(parsed) && parsed > 0) lineNum = parsed;
  }

  // GitLab/Gongfeng line_code format: "<sha1>_<old_line>_<new_line>"
  if (lineNum === null && note.line_code) {
    const parts = note.line_code.split("_");
    const oldL = Number(parts.at(-2));
    const newL = Number(parts.at(-1));
    if (side === "left" && Number.isSafeInteger(oldL) && oldL > 0) {
      lineNum = oldL;
    } else if (Number.isSafeInteger(newL) && newL > 0) {
      lineNum = newL;
      side = "right";
    } else if (Number.isSafeInteger(oldL) && oldL > 0) {
      lineNum = oldL;
      side = "left";
    }
  }

  return {
    path: filePath,
    line: lineNum !== null ? PositiveInt.make(lineNum) : null,
    side,
  };
}

function toThreadComment(note: GongfengRawNote, mrUrl: string): PullRequestThreadComment {
  const id = String(note.id).trim();
  return {
    id: TrimmedNonEmptyString.make(id),
    author: toActor(note.author),
    body: note.body ?? note.note ?? "",
    createdAt: safeIso(note.created_at ?? note.updated_at),
    editedAt:
      note.updated_at && note.updated_at !== note.created_at ? safeIso(note.updated_at) : null,
    url: `${mrUrl}#note_${id}`,
  };
}

function decodeBase64Utf8(content: string, encoding: string | null | undefined): string {
  if ((encoding ?? "base64").toLowerCase() === "base64") {
    return Buffer.from(content.replace(/\s+/gu, ""), "base64").toString("utf8");
  }
  return content;
}

export interface GongfengPullRequestProviderExtras {
  readonly threadCapabilities: typeof threadCapabilities;
  readonly createReviewThread: (
    input: ProviderRepositoryRef & {
      readonly number: number;
      readonly path: string;
      readonly line: number;
      readonly side: PullRequestDiffSide;
      readonly body: string;
    },
  ) => Effect.Effect<void, PullRequestProviderError>;
}

/** @public */
export const make = Effect.gen(function* () {
  const api = yield* GongfengApi.GongfengApi;

  const mapError = (operation: string) =>
    Effect.mapError(
      (error: GongfengApi.GongfengApiError) =>
        new PullRequestProviderError({
          provider: definition.kind,
          operation,
          reason: error.reason,
          detail: error.detail,
          cause: error,
        }),
    );

  const fail = (operation: string, reason: PullRequestProviderError["reason"], detail: string) =>
    new PullRequestProviderError({
      provider: definition.kind,
      operation,
      reason,
      detail,
    });

  const readMrDetail = Effect.fn("GongfengPullRequestProvider.readMrDetail")(function* (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number },
  ) {
    const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
    const mr = yield* api
      .json(
        {
          host: input.host,
          operation,
          path: `/projects/${encoded}/merge_request/iid/${input.number}`,
        },
        GongfengMergeRequestRaw,
      )
      .pipe(mapError(operation));
    api.rememberMergeRequestGlobalId({
      host: input.host,
      repository: input.repository,
      iid: mr.iid,
      globalId: mr.id,
    });
    return mr;
  });

  const resolveGlobalId = (
    operation: string,
    input: ProviderRepositoryRef & { readonly number: number },
  ) =>
    api
      .resolveMergeRequestGlobalId({
        host: input.host,
        repository: input.repository,
        iid: input.number,
      })
      .pipe(mapError(operation));

  // v3 returns all patches with the file counts. Share that response briefly with the code tab.
  const changes = yield* Cache.makeWith(
    ({
      host,
      repository,
      globalId,
    }: {
      host: string;
      repository: string;
      number: number;
      globalId: number;
    }) =>
      api.json(
        {
          host,
          operation: "getDiff",
          path: `/projects/${GongfengApi.encodeGongfengProjectPath(repository)}/merge_request/${globalId}/changes`,
        },
        GongfengChangesResponseRaw,
      ),
    {
      capacity: 2,
      timeToLive: (exit) => (Exit.isSuccess(exit) ? Duration.seconds(15) : Duration.zero),
    },
  );
  const readChanges = (input: ProviderRepositoryRef & { number: number }, globalId: number) =>
    Cache.get(changes, {
      host: input.host,
      repository: input.repository,
      number: input.number,
      globalId,
    });

  const createReviewThread: GongfengPullRequestProviderExtras["createReviewThread"] = Effect.fn(
    "GongfengPullRequestProvider.createReviewThread",
  )(function* (input) {
    const globalId = yield* resolveGlobalId("createReviewThread", input);
    const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
    yield* api
      .request({
        host: input.host,
        operation: "createReviewThread",
        method: "POST",
        path: `/projects/${encoded}/merge_requests/${globalId}/notes`,
        body: {
          body: input.body,
          path: input.path,
          line: String(input.line),
          line_type: input.side === "left" ? "old" : "new",
        },
      })
      .pipe(mapError("createReviewThread"));
  });

  const postComment = Effect.fn("GongfengPullRequestProvider.comment")(function* (
    input: ProviderRepositoryRef & { readonly number: number; readonly body: string },
  ) {
    const globalId = yield* resolveGlobalId("comment", input);
    const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
    yield* api
      .request({
        host: input.host,
        operation: "comment",
        method: "POST",
        path: `/projects/${encoded}/merge_requests/${globalId}/notes`,
        body: { body: input.body },
      })
      .pipe(mapError("comment"));
  });

  const replyToThread = Effect.fn("GongfengPullRequestProvider.replyToThread")(function* (
    input: Parameters<PullRequestProviderApi["replyToThread"]>[0],
  ) {
    const globalId = yield* resolveGlobalId("replyToThread", input);
    const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
    const wrapped = `> Replying to note #${input.threadId.trim()}\n\n${input.body}`;
    yield* api
      .request({
        host: input.host,
        operation: "replyToThread",
        method: "POST",
        path: `/projects/${encoded}/merge_requests/${globalId}/notes`,
        body: { body: wrapped },
      })
      .pipe(mapError("replyToThread"));
  });

  const readFileAtRef = Effect.fn("GongfengPullRequestProvider.readFileAtRef")(function* (
    input: ProviderRepositoryRef,
    sha: string,
    filePath: string,
  ) {
    const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
    const file = yield* api
      .json(
        {
          host: input.host,
          operation: "getDiffFileContents",
          path: `/projects/${encoded}/repository/files`,
          query: {
            ref: sha,
            file_path: filePath,
          },
        },
        GongfengRepositoryFileRaw,
      )
      .pipe(mapError("getDiffFileContents"));
    return decodeBase64Utf8(file.content, file.encoding);
  });

  const provider: PullRequestProviderApi & GongfengPullRequestProviderExtras = {
    kind: definition.kind,
    capabilities: CAPABILITIES,
    threadCapabilities,
    unavailableRequirement: { missing: GONGFENG_TOKEN_HINT },
    readersMayComment: true,
    readsPublicHostWithoutCheckout: true,

    getViewer: Effect.fn("GongfengPullRequestProvider.getViewer")(function* (input) {
      const host = input.host ?? definition.publicHost ?? "git.code.tencent.com";
      const user = yield* api.getCurrentUser(host).pipe(mapError("getViewer"));
      return user.username;
    }),

    listChangeRequests: Effect.fn("GongfengPullRequestProvider.listChangeRequests")(
      function* (input) {
        const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
        const stateParam =
          input.state === "open"
            ? "opened"
            : input.state === "closed"
              ? "closed"
              : input.state === "merged"
                ? "merged"
                : "all";

        const currentUser =
          input.involvement === "all"
            ? null
            : yield* api.getCurrentUser(input.host).pipe(Effect.orElseSucceed(() => null));

        const startPage =
          input.cursor?.resumeAfter && /^\d+$/u.test(input.cursor.resumeAfter)
            ? Number(input.cursor.resumeAfter)
            : 1;

        const query: Record<string, string | number | undefined> = {
          state: stateParam,
          order_by: "updated_at",
          sort: "desc",
        };

        const viewerLogin = (currentUser?.username ?? input.viewer).trim().toLowerCase();
        const items: Array<ProviderChangeRequest> = [];
        const maxScanPages = input.involvement === "all" ? 1 : 3;
        const perPage = Math.min(Math.max(input.limit, 1), 100);

        let currentPage = startPage;
        let nextPage: number | null = null;
        let truncated = false;

        for (let scanned = 0; scanned < maxScanPages; scanned++) {
          const paged = yield* api
            .pages(
              {
                host: input.host,
                operation: "listChangeRequests",
                path: `/projects/${encoded}/merge_requests`,
                query,
                perPage,
                maxPages: 1,
                startPage: currentPage,
              },
              GongfengMergeRequestRaw,
            )
            .pipe(mapError("listChangeRequests"));

          for (const mr of paged.items) {
            api.rememberMergeRequestGlobalId({
              host: input.host,
              repository: input.repository,
              iid: mr.iid,
              globalId: mr.id,
            });
            const mapped = toProviderChangeRequest(input, mr);
            if (input.involvement === "authored") {
              const authorMatch =
                (currentUser !== null && mr.author?.id === currentUser.id) ||
                mapped.author?.login.toLowerCase() === viewerLogin;
              if (!authorMatch) continue;
            } else if (input.involvement === "reviewing") {
              const reviewerMatch =
                (currentUser !== null &&
                  (mr.assignee?.id === currentUser.id ||
                    (mr.assignees ?? []).some((a) => a.id === currentUser.id) ||
                    (mr.reviewers ?? []).some(
                      (r) => (r.reviewer?.id ?? r.id) === currentUser.id,
                    ))) ||
                mapped.reviewRequestLogins.some((login) => login.toLowerCase() === viewerLogin);
              if (!reviewerMatch) continue;
            }
            items.push(mapped);
            if (items.length >= input.limit) break;
          }

          nextPage = paged.nextPage;
          truncated = truncated || paged.truncated || nextPage !== null;
          if (items.length >= input.limit || nextPage === null) {
            break;
          }
          currentPage = nextPage;
        }

        return {
          items,
          truncated: truncated || nextPage !== null,
          continues: nextPage !== null,
          ...(nextPage !== null ? { resumeAfter: String(nextPage) } : {}),
        };
      },
    ),

    getChangeRequestPreview: Effect.fn("GongfengPullRequestProvider.getChangeRequestPreview")(
      function* (input) {
        return toProviderChangeRequest(
          input,
          yield* readMrDetail("getChangeRequestPreview", input),
        );
      },
    ),

    getChangeRequestSummary: Effect.fn("GongfengPullRequestProvider.getChangeRequestSummary")(
      function* (input) {
        const mr = yield* readMrDetail("getChangeRequestSummary", input);
        const headSha = mr.source_commit?.trim() || mr.sha?.trim();
        return {
          ...toProviderChangeRequest(input, mr),
          additions: mr.additions ?? undefined,
          deletions: mr.deletions ?? undefined,
          ...(headSha ? { headSha } : {}),
        };
      },
    ),

    getChangeRequest: Effect.fn("GongfengPullRequestProvider.getChangeRequest")(function* (input) {
      const mr = yield* readMrDetail("getChangeRequest", input);
      const base = toProviderChangeRequest(input, mr);
      const reviewers = extractReviewers(mr);
      const headSha = mr.source_commit?.trim() || mr.sha?.trim() || null;
      const count =
        mr.changes_count != null && /^\d+$/u.test(String(mr.changes_count))
          ? Number(mr.changes_count)
          : undefined;
      const changesDoc =
        count === undefined || (count > 0 && (mr.additions == null || mr.deletions == null))
          ? yield* readChanges(input, mr.id).pipe(
              Effect.timeout("5 seconds"),
              Effect.orElseSucceed(() => null),
            )
          : null;
      const rows = changeFiles(changesDoc);
      let additions = 0;
      let deletions = 0;
      for (const row of rows) {
        const stats = changeStats(row);
        additions += stats.additions;
        deletions += stats.deletions;
      }
      const viewerPermissions: PullRequestViewerPermissions = {
        actions: [...CAPABILITIES.actions],
        comment: true,
        resolve: false,
        verdicts: ["comment"],
        requestReviewers: false,
      };
      return {
        ...base,
        headSha,
        body: mr.description ?? "",
        changedFiles: Math.max(count ?? 0, changesDoc?.files_total ?? 0, rows.length),
        additions: mr.additions ?? changesDoc?.additions ?? additions,
        deletions: mr.deletions ?? changesDoc?.deletions ?? deletions,
        mergedAt: mr.merged_at ? safeIso(mr.merged_at) : null,
        mergeCommitSha: mr.merge_commit_sha?.trim() || null,
        closedAt: mr.closed_at ? safeIso(mr.closed_at) : null,
        reviewers,
        checks: [],
        mergeCapabilities: {
          merge: true,
          squash: false,
          rebase: false,
        },
        viewerPermissions,
      } satisfies ProviderChangeRequestDetail;
    }),

    forgetChangeRequestReads: Effect.fn("GongfengPullRequestProvider.forgetChangeRequestReads")(
      function* (scope?: {
        readonly host?: string;
        readonly repository: string;
        readonly number?: number;
      }) {
        for (const key of Array.from(yield* Cache.keys(changes))) {
          if (
            !scope ||
            (key.repository.toLowerCase() === scope.repository.toLowerCase() &&
              (scope.host === undefined || key.host.toLowerCase() === scope.host.toLowerCase()) &&
              (scope.number === undefined || key.number === scope.number))
          ) {
            yield* Cache.invalidate(changes, key);
          }
        }
        api.forgetMergeRequestGlobalId(
          scope
            ? {
                ...(scope.host !== undefined ? { host: scope.host } : {}),
                repository: scope.repository,
                ...(scope.number !== undefined ? { iid: scope.number } : {}),
              }
            : undefined,
        );
      },
    ),

    getDiff: Effect.fn("GongfengPullRequestProvider.getDiff")(function* (input) {
      const globalId = yield* resolveGlobalId("getDiff", input);
      const doc = yield* readChanges(input, globalId).pipe(mapError("getDiff"));
      const rows = changeFiles(doc);
      const filtered = input.path
        ? rows.filter((row) => {
            const paths = changePaths(row);
            return paths?.newPath === input.path || paths?.oldPath === input.path;
          })
        : rows;
      const omittedFileStats = filtered.flatMap((row) => {
        const paths = changePaths(row);
        return paths && omitted(row) ? [{ path: paths.path, ...changeStats(row) }] : [];
      });
      const incomplete = Boolean(
        doc.over_flow ||
        doc.overflow ||
        doc.compare_timeout ||
        (doc.files_total != null && doc.files_total > rows.length),
      );
      return {
        patch: buildGongfengUnifiedPatch(filtered),
        truncated: omittedFileStats.length > 0 || (incomplete && (!input.path || !filtered.length)),
        ...(omittedFileStats.length ? { omittedFileStats } : {}),
        nextCursor: null,
      } satisfies ProviderDiffSlice;
    }),

    getDiffFileContents: Effect.fn("GongfengPullRequestProvider.getDiffFileContents")(
      function* (input) {
        const mr = yield* readMrDetail("getDiffFileContents", input);
        const headSha = input.commit?.trim() || mr.source_commit?.trim() || mr.sha?.trim();
        const baseSha = mr.base_commit?.trim() || mr.target_commit?.trim();
        if (!headSha || !baseSha) {
          return yield* fail(
            "getDiffFileContents",
            "failed",
            "Tencent Gongfeng did not return base and head commit SHAs for this merge request.",
          );
        }
        const [oldContents, newContents] = yield* Effect.all(
          [
            input.changeType === "new"
              ? Effect.succeed("")
              : readFileAtRef(input, baseSha, input.oldPath),
            input.changeType === "deleted"
              ? Effect.succeed("")
              : readFileAtRef(input, headSha, input.newPath),
          ],
          { concurrency: 2 },
        );
        return { oldContents, newContents } satisfies ProviderDiffFileContents;
      },
    ),

    getChangeRequestActivity: Effect.fn("GongfengPullRequestProvider.getChangeRequestActivity")(
      function* (input) {
        const globalId = yield* resolveGlobalId("getChangeRequestActivity", input);
        const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
        const mrUrl = `https://${input.host}/${input.repository}/merge_requests/${input.number}`;

        const paged = yield* api
          .pages(
            {
              host: input.host,
              operation: "getChangeRequestActivity",
              path: `/projects/${encoded}/merge_request/${globalId}/comments`,
              perPage: 100,
              maxPages: 5,
            },
            GongfengRawNoteSchema,
          )
          .pipe(
            Effect.catchIf(
              (err) => err.status === 404 || err.status === 405,
              () =>
                api.pages(
                  {
                    host: input.host,
                    operation: "getChangeRequestActivity",
                    path: `/projects/${encoded}/merge_requests/${globalId}/notes`,
                    perPage: 100,
                    maxPages: 5,
                  },
                  GongfengRawNoteSchema,
                ),
            ),
            mapError("getChangeRequestActivity"),
          );

        const threads = gongfengThreads(paged.items);
        const comments: Array<PullRequestComment> = [];
        const reviewThreads: Array<PullRequestReviewThread> = [];
        const overviewThreads: Array<PullRequestOverviewThread> = [];

        for (const thread of threads) {
          const root = thread.notes[0];
          if (!root) continue;
          const anchor = parseLineAnchor(root);
          const threadComments = thread.notes.map((n) => toThreadComment(n, mrUrl));
          if (anchor !== null) {
            reviewThreads.push({
              id: TrimmedNonEmptyString.make(thread.id),
              path: anchor.path,
              line: anchor.line,
              side: anchor.side,
              isResolved: false,
              isOutdated: Boolean(root.outdated),
              comments: threadComments,
              commentCount: NonNegativeInt.make(threadComments.length),
              canResolve: false,
            });
          } else if (thread.notes.length > 1) {
            overviewThreads.push({
              id: TrimmedNonEmptyString.make(thread.id),
              path: null,
              line: null,
              side: "right",
              isResolved: false,
              isOutdated: false,
              comments: threadComments,
              commentCount: NonNegativeInt.make(threadComments.length),
              canResolve: false,
            });
          } else {
            const first = threadComments[0]!;
            comments.push({
              id: first.id,
              kind: "issue-comment",
              author: first.author,
              body: first.body,
              createdAt: first.createdAt,
              editedAt: first.editedAt ?? null,
              url: first.url,
              path: null,
              reviewState: null,
            });
          }
        }

        return {
          comments,
          commentCount: NonNegativeInt.make(comments.length),
          commentsTruncated: paged.truncated,
          reviewThreadsTruncated: paged.truncated,
          reviewThreads,
          overviewThreads,
          commits: [],
        } satisfies ProviderChangeRequestActivity;
      },
    ),

    getViewerPermissions: Effect.fn("GongfengPullRequestProvider.getViewerPermissions")(
      function* (input) {
        const mr = yield* readMrDetail("getViewerPermissions", input);
        return {
          actions: [...CAPABILITIES.actions],
          comment: true,
          resolve: false,
          verdicts: ["comment"],
          requestReviewers: false,
          headSha: mr.source_commit?.trim() || mr.sha?.trim() || null,
          ...(input.threadId !== undefined ? { threadVerified: true } : {}),
        };
      },
    ),

    runAction: Effect.fn("GongfengPullRequestProvider.runAction")(function* (input) {
      const globalId = yield* resolveGlobalId("runAction", input);
      const encoded = GongfengApi.encodeGongfengProjectPath(input.repository);
      if (input.action === "merge") {
        yield* api
          .request({
            host: input.host,
            operation: "runAction.merge",
            method: "PUT",
            path: `/projects/${encoded}/merge_request/${globalId}/merge`,
            body: {},
          })
          .pipe(mapError("runAction"));
        return;
      }
      if (input.action === "close" || input.action === "reopen") {
        yield* api
          .request({
            host: input.host,
            operation: `runAction.${input.action}`,
            method: "PUT",
            path: `/projects/${encoded}/merge_request/${globalId}`,
            body: { state_event: input.action },
          })
          .pipe(mapError("runAction"));
        return;
      }
      return yield* fail(
        "runAction",
        "failed",
        `Tencent Gongfeng does not support the '${input.action}' action.`,
      );
    }),

    comment: postComment,
    createReviewThread,

    submitReview: Effect.fn("GongfengPullRequestProvider.submitReview")(function* (input) {
      if (input.body.trim().length > 0) {
        yield* postComment({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          body: input.body,
        });
      }
      for (const draft of input.comments) {
        const line =
          draft.position.kind === "deleted"
            ? draft.position.oldLine
            : draft.position.kind === "added"
              ? draft.position.newLine
              : draft.position.side === "left"
                ? draft.position.oldLine
                : draft.position.newLine;
        const side: PullRequestDiffSide =
          draft.position.kind === "deleted"
            ? "left"
            : draft.position.kind === "added"
              ? "right"
              : draft.position.side;
        yield* createReviewThread({
          cwd: input.cwd,
          host: input.host,
          repository: input.repository,
          number: input.number,
          path: draft.path,
          line,
          side,
          body: draft.body,
        });
      }
    }),

    listReviewerCandidates: () => Effect.succeed({ candidates: [], truncated: false }),

    setReviewerRequest: () =>
      Effect.fail(
        fail(
          "setReviewerRequest",
          "failed",
          "Tencent Gongfeng does not support requesting reviewers through this provider.",
        ),
      ),

    replyToThread,

    setReaction: () =>
      Effect.fail(
        fail(
          "setReaction",
          "failed",
          "Tencent Gongfeng does not support comment reactions via API v3.",
        ),
      ),

    setThreadResolution: () =>
      Effect.fail(
        fail(
          "setThreadResolution",
          "failed",
          "Tencent Gongfeng does not support resolving review threads via API v3.",
        ),
      ),
  };

  return provider;
});
