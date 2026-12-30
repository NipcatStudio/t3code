import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import * as GongfengApi from "../src/server/GongfengApi.ts";
import * as GongfengCredentials from "../src/server/GongfengCredentials.ts";
import * as GongfengPullRequestProvider from "../src/server/GongfengPullRequestProvider.ts";
import * as GongfengSourceControlProvider from "../src/server/GongfengSourceControlProvider.ts";
import {
  definition,
  GONGFENG_PUBLIC_HOST,
  parseExtraHosts,
  parseGongfengChangeRequestUrl,
} from "../src/shared/definition.ts";

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Unknown));

interface SentRequest {
  readonly method: string;
  readonly path: string;
  readonly query: URLSearchParams;
  readonly host: string;
  readonly headers: Readonly<Record<string, string | undefined>>;
  readonly body: unknown;
  readonly redirect: string | undefined;
}

function fakeGongfeng(
  handler: (request: SentRequest) =>
    | Response
    | {
        readonly status?: number;
        readonly body: unknown;
        readonly headers?: Record<string, string>;
      },
  options: {
    readonly env?: NodeJS.ProcessEnv;
    readonly homeDir?: string;
    readonly settingsToken?: string;
    readonly extraHosts?: string;
  } = {},
) {
  const sent: Array<SentRequest> = [];
  const client = HttpClient.make(
    (request: HttpClientRequest.HttpClientRequest, _url, _signal, fiber) => {
      const url = new URL(request.url);
      const entry: SentRequest = {
        method: request.method,
        path: url.pathname.startsWith("/api/v3")
          ? url.pathname.slice("/api/v3".length)
          : url.pathname,
        query: url.searchParams,
        host: url.host,
        headers: request.headers,
        body:
          request.body._tag === "Uint8Array"
            ? decodeJson(new TextDecoder().decode(request.body.body))
            : undefined,
        redirect: Context.getOrUndefined(fiber.context, FetchHttpClient.RequestInit)?.redirect,
      };
      sent.push(entry);
      const handled = handler(entry);
      const response =
        handled instanceof Response
          ? handled
          : new Response(encodeJson(handled.body), {
              status: handled.status ?? 200,
              headers: {
                "content-type": "application/json",
                ...handled.headers,
              },
            });
      return Effect.succeed(HttpClientResponse.fromWeb(request, response));
    },
  );

  const sourceControlHosts =
    options.settingsToken !== undefined || options.extraHosts !== undefined
      ? {
          [definition.kind]: {
            ...(options.settingsToken !== undefined ? { token: options.settingsToken } : {}),
            ...(options.extraHosts !== undefined ? { extraHosts: options.extraHosts } : {}),
          },
        }
      : {};

  const hostLayer = TestSourceControlHost.layer({
    settings: { ...DEFAULT_SERVER_SETTINGS, sourceControlHosts },
  });

  const baseLayer = Layer.mergeAll(
    NodeServices.layer,
    hostLayer,
    Layer.succeed(
      HostProcess.Environment,
      options.env ?? { NIPCAT_GONGFENG_TOKEN: "test-private-token" },
    ),
    Layer.succeed(HostProcess.HomeDirectory, options.homeDir ?? "/nonexistent-home"),
    Layer.succeed(HttpClient.HttpClient, client),
  );

  const apiLayer = GongfengApi.layer.pipe(
    Layer.provideMerge(GongfengCredentials.layer),
    Layer.provideMerge(baseLayer),
  );

  return { layer: apiLayer, sent };
}

const target = {
  cwd: "/repo",
  host: GONGFENG_PUBLIC_HOST,
  repository: "example-org/example-repo",
  number: 42,
};

const sampleMr = {
  id: 90042,
  iid: 42,
  title: "Add feature module",
  description: "Detailed MR description",
  state: "opened",
  source_branch: "feat/demo",
  target_branch: "main",
  source_commit: "1111111111111111111111111111111111111111",
  target_commit: "2222222222222222222222222222222222222222",
  base_commit: "3333333333333333333333333333333333333333",
  merge_status: "can_be_merged",
  work_in_progress: false,
  web_url: "https://git.code.tencent.com/example-org/example-repo/merge_requests/42",
  created_at: "2026-12-20T08:00:00Z",
  updated_at: "2026-12-25T10:30:00Z",
  merged_at: null,
  closed_at: null,
  author: { id: 101, username: "alice", name: "Alice", avatar_url: null },
  reviewers: [{ id: 202, username: "bob", name: "Bob", avatar_url: null }],
  labels: ["backend"],
  changes_count: "2",
};

describe("Gongfeng definition URL & host parsing", () => {
  it("parses both /merge_requests/:iid and /-/merge_requests/:iid URLs", () => {
    const plain = parseGongfengChangeRequestUrl(
      new URL("https://git.code.tencent.com/example-org/sub/repo/merge_requests/42"),
    );
    assert.deepStrictEqual(plain, {
      host: "git.code.tencent.com",
      repository: "example-org/sub/repo",
      number: 42,
      repositoryUrl: "https://git.code.tencent.com/example-org/sub/repo",
    });

    const dashed = parseGongfengChangeRequestUrl(
      new URL("https://git.code.tencent.com/example-org/repo/-/merge_requests/99/diffs"),
    );
    assert.deepStrictEqual(dashed, {
      host: "git.code.tencent.com",
      repository: "example-org/repo",
      number: 99,
      repositoryUrl: "https://git.code.tencent.com/example-org/repo",
    });

    const woa = parseGongfengChangeRequestUrl(
      new URL("https://git.woa.com/team/project/merge_requests/7"),
    );
    assert.strictEqual(woa?.host, "git.woa.com");
    assert.strictEqual(woa?.number, 7);

    // Must not steal GitLab's `/-/merge_requests/` URLs (including self-hosted non-gitlab domains).
    assert.isNull(
      parseGongfengChangeRequestUrl(new URL("https://gitlab.com/group/repo/-/merge_requests/5")),
    );
    assert.isNull(
      parseGongfengChangeRequestUrl(
        new URL("https://gitlab.example.com/group/repo/-/merge_requests/5"),
      ),
    );
    assert.isNull(
      parseGongfengChangeRequestUrl(
        new URL("https://salsa.debian.org/debian/dpkg/-/merge_requests/42"),
      ),
    );
  });

  it("recognizes default Gongfeng hosts and parses extraHosts", () => {
    assert.strictEqual(
      definition.recognizeRemote({
        remoteUrl: "https://git.code.tencent.com/example-org/repo.git",
        host: "git.code.tencent.com",
        hostname: "git.code.tencent.com",
      })?.kind,
      "gongfeng",
    );
    assert.strictEqual(
      definition.recognizeRemote({
        remoteUrl: "git@corp.code.tencent.com:org/repo.git",
        host: "corp.code.tencent.com",
        hostname: "corp.code.tencent.com",
      })?.kind,
      "gongfeng",
    );
    assert.strictEqual(
      definition.recognizeRemote({
        remoteUrl: "https://git.woa.com/org/repo.git",
        host: "git.woa.com",
        hostname: "git.woa.com",
      })?.kind,
      "gongfeng",
    );
    assert.isNull(
      definition.recognizeRemote({
        remoteUrl: "https://github.com/org/repo.git",
        host: "github.com",
        hostname: "github.com",
      }),
    );
    const extras = parseExtraHosts("https://git.internal.example, code.example.org:8443");
    assert.isTrue(extras.has("git.internal.example"));
    assert.isTrue(extras.has("code.example.org:8443"));
    assert.isTrue(extras.has("code.example.org"));
  });
});

describe("GongfengCredentials three-tier chain & host isolation", () => {
  it.effect(
    "prefers settings token > env token > read-only review-lens file and enforces host scope",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tmpHome = yield* fs.makeTempDirectoryScoped({ prefix: "gf-cred-test-" });
        const tokenDir = path.join(tmpHome, ".config", "review-lens");
        yield* fs.makeDirectory(tokenDir, { recursive: true });
        yield* fs.writeFileString(path.join(tokenDir, "gongfeng.token"), "file-fallback-token\n");

        // Tier 1: settings wins over env and file
        const s1 = fakeGongfeng(() => ({ body: {} }), {
          settingsToken: "oauth2:settings-secret",
          env: { NIPCAT_GONGFENG_TOKEN: "env-secret" },
          homeDir: tmpHome,
        });
        const c1 = yield* Effect.flatMap(GongfengCredentials.GongfengCredentials, (c) =>
          c.get(GONGFENG_PUBLIC_HOST),
        ).pipe(Effect.provide(s1.layer));
        assert.strictEqual(c1.source, "settings");
        assert.strictEqual(Redacted.value(c1.token), "oauth2:settings-secret");
        assert.deepStrictEqual(GongfengCredentials.gongfengAuthHeader(Redacted.value(c1.token)), {
          "oauth-token": "settings-secret",
        });
        assert.deepStrictEqual(GongfengCredentials.gongfengAuthHeader("Bearer token"), {
          authorization: "Bearer token",
        });

        // Tier 2: env wins over file, strictly bound to host
        const s2 = fakeGongfeng(() => ({ body: {} }), {
          env: { NIPCAT_GONGFENG_TOKEN: "env-secret" },
          homeDir: tmpHome,
        });
        const c2 = yield* Effect.flatMap(GongfengCredentials.GongfengCredentials, (c) =>
          c.get(GONGFENG_PUBLIC_HOST),
        ).pipe(Effect.provide(s2.layer));
        assert.strictEqual(c2.source, "env");
        assert.deepStrictEqual(GongfengCredentials.gongfengAuthHeader(Redacted.value(c2.token)), {
          "private-token": "env-secret",
        });

        // Env token must NOT leak to another host (even git.woa.com when bound to default)
        const c2Other = yield* Effect.flatMap(GongfengCredentials.GongfengCredentials, (c) =>
          c.get("git.woa.com"),
        ).pipe(Effect.flip, Effect.provide(s2.layer));
        assert.strictEqual(c2Other._tag, "GongfengNotConfiguredError");

        // Unknown third-party host is rejected outright
        const c2Evil = yield* Effect.flatMap(GongfengCredentials.GongfengCredentials, (c) =>
          c.get("evil.example.com"),
        ).pipe(Effect.flip, Effect.provide(s2.layer));
        assert.strictEqual(c2Evil._tag, "GongfengHostDisallowedError");

        // Tier 3: file fallback only for default public host
        const s3 = fakeGongfeng(() => ({ body: {} }), {
          env: {},
          homeDir: tmpHome,
        });
        const c3 = yield* Effect.flatMap(GongfengCredentials.GongfengCredentials, (c) =>
          c.get(GONGFENG_PUBLIC_HOST),
        ).pipe(Effect.provide(s3.layer));
        assert.strictEqual(c3.source, "file");
        assert.strictEqual(Redacted.value(c3.token), "file-fallback-token");
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("only reports a rejected token after an HTTP 401", () =>
    Effect.gen(function* () {
      for (const [token, expected, calls] of [
        ["", GongfengCredentials.GONGFENG_TOKEN_HINT, 0],
        ["invalid token", "The Tencent Gongfeng access token contains invalid characters.", 0],
        [
          "expired",
          "Tencent Gongfeng rejected the access token. Update it in Settings → Source control & issues.",
          1,
        ],
      ] as const) {
        const { layer, sent } = fakeGongfeng(
          () => ({ status: 401, body: { message: "Unauthorized" } }),
          { env: {}, settingsToken: token },
        );
        const provider = yield* GongfengPullRequestProvider.make.pipe(Effect.provide(layer));
        const error = yield* Effect.flip(provider.getViewer(target));
        assert.strictEqual(error.reason, "unauthenticated");
        assert.strictEqual(
          provider.unavailableRequirement?.unauthenticated ?? error.detail,
          expected,
        );
        assert.strictEqual(sent.length, calls);
      }
    }),
  );

  it.effect("invalidates cached credential on HTTP 401 and refreshes from updated file", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const tmpHome = yield* fs.makeTempDirectoryScoped({ prefix: "gf-401-test-" });
      const tokenDir = path.join(tmpHome, ".config", "review-lens");
      const tokenFile = path.join(tokenDir, "gongfeng.token");
      yield* fs.makeDirectory(tokenDir, { recursive: true });
      yield* fs.writeFileString(tokenFile, "stale-token\n");

      let calls = 0;
      const server = fakeGongfeng(
        (req) => {
          calls += 1;
          if (req.headers["private-token"] === "stale-token") {
            return { status: 401, body: { message: "401 Unauthorized" } };
          }
          return { body: { id: 101, username: "alice", name: "Alice" } };
        },
        { env: {}, homeDir: tmpHome },
      );

      yield* Effect.gen(function* () {
        const api = yield* GongfengApi.GongfengApi;
        const firstErr = yield* api.getCurrentUser(GONGFENG_PUBLIC_HOST).pipe(Effect.flip);
        assert.strictEqual(firstErr.reason, "unauthenticated");

        // Rotate token file; because 401 invalidated cache, next call immediately picks up fresh token.
        yield* fs.writeFileString(tokenFile, "fresh-token\n");
        const user = yield* api.getCurrentUser(GONGFENG_PUBLIC_HOST);
        assert.strictEqual(user.username, "alice");
        assert.isAtLeast(calls, 2);
      }).pipe(Effect.provide(server.layer));
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("GongfengPullRequestProvider & GongfengSourceControlProvider", () => {
  it.effect("traces JSON syntax and schema failures without recording response data", () => {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const server = fakeGongfeng((req) => {
      if (req.path === "/invalid") return new Response("private-body");
      if (req.path === "/list") return { body: [{ "private-key": "private-value" }] };
      return { body: { files: [{ a_mode: { value: "private-value" } }] } };
    });
    return Effect.gen(function* () {
      const api = yield* GongfengApi.GongfengApi;
      const input = { host: target.host, operation: "getDiff", path: "/changes" };
      const schema = Schema.Struct({ files: Schema.Array(Schema.Struct({ a_mode: Schema.Int })) });
      const mismatch = yield* api.json(input, schema).pipe(Effect.flip, Effect.withSpan("changes"));
      const invalid = yield* api
        .json({ ...input, path: "/invalid" }, schema)
        .pipe(Effect.flip, Effect.withSpan("invalid"));
      const list = yield* api
        .pages(
          { ...input, operation: "listChangeRequests", path: "/list" },
          Schema.Record(Schema.String, Schema.Int),
        )
        .pipe(Effect.flip);
      assert.strictEqual(mismatch.detail, "Tencent Gongfeng returned an unreadable JSON response.");
      assert.strictEqual(invalid.detail, mismatch.detail);
      assert.strictEqual(list.detail, "Tencent Gongfeng returned an unreadable paged list.");
      const diagnostics = spans
        .filter((span) => span.attributes.has("gongfeng.decode.failure"))
        .map(({ attributes }) => [
          attributes.get("gongfeng.operation"),
          attributes.get("gongfeng.decode.failure"),
          attributes.get("gongfeng.decode.path"),
        ]);
      assert.deepStrictEqual(diagnostics, [
        ["getDiff", "schema", "$.files[0].a_mode"],
        ["getDiff", "json", undefined],
        ["listChangeRequests", "schema", "$[0].*"],
      ]);
      const attributes = spans.flatMap((span) => [...span.attributes]);
      assert.notInclude(encodeJson(attributes), "private-");
    }).pipe(Effect.provide(server.layer), Effect.withTracer(tracer));
  });

  it("keeps edited renames, quotes unsafe paths and leaves complete patches intact", () => {
    const patch = GongfengPullRequestProvider.buildGongfengUnifiedPatch([
      {
        old_path: "before.ts",
        new_path: "after\tname.ts",
        renamed_file: true,
        diff: "@@ -1 +1 @@\r\n-old\r\n+new\r\n",
      },
    ]);
    assert.include(
      patch,
      'similarity index 0%\nrename from before.ts\nrename to "after\\tname.ts"\n',
    );
    assert.include(patch, '--- a/before.ts\n+++ "b/after\\tname.ts"\n@@ -1 +1 @@\n-old\n+new\n');
    assert.strictEqual(
      GongfengPullRequestProvider.buildGongfengUnifiedPatch([
        { new_path: "after\tname.ts", diff: patch },
      ]),
      patch,
    );
  });

  it.effect(
    "uses v3 files for details and patches without fetching changes for lists, previews or polls",
    () => {
      const mr = {
        ...sampleMr,
        changes_count: undefined,
        web_url: null,
        merge_status: null,
        reviewers: [{ reviewer: { username: "bob" } }],
        labels: [{ name: "backend", color: "#abcdef" }],
      };
      const server = fakeGongfeng((req) => {
        if (req.path.endsWith("/merge_requests")) return { body: [mr] };
        if (req.path.endsWith("/iid/42")) return { body: mr };
        assert.strictEqual(
          req.path,
          "/projects/example-org%2Fexample-repo/merge_request/90042/changes",
        );
        return {
          body: {
            files: [
              {
                old_path: "src/example.ts",
                new_path: "src/example.ts",
                a_mode: 33188,
                b_mode: 33188,
                new_file: false,
                renamed_file: false,
                deleted_file: false,
                is_too_large: false,
                is_collapse: false,
                additions: 2,
                deletions: 1,
                diff: "@@ -1 +1,2 @@\n-old\n+first\n+second\n",
              },
              {
                old_path: "/dev/null",
                new_path: "new.sh",
                a_mode: 0,
                b_mode: 33261,
                new_file: true,
                diff: "@@ -0,0 +1 @@\n+hello\n\\ No newline at end of file\n",
                additions: 1,
                deletions: 0,
              },
              {
                old_path: "gone",
                new_path: "/dev/null",
                a_mode: 33188,
                b_mode: 0,
                deleted_file: true,
                diff: "@@ -1 +0,0 @@\n-gone\n",
              },
              {
                old_path: "old",
                new_path: "new",
                a_mode: 40960,
                b_mode: 57344,
                renamed_file: true,
                diff: "",
              },
              { new_path: "huge", is_too_large: true, diff: null, additions: 80, deletions: 12 },
              { new_path: "hidden", is_collapse: true, diff: "", additions: 7, deletions: 3 },
              { new_path: "empty", new_file: true, b_mode: 33188, diff: "" },
            ],
          },
        };
      });
      return Effect.gen(function* () {
        const provider = yield* GongfengPullRequestProvider.make;
        const page = yield* provider.listChangeRequests({
          ...target,
          state: "open",
          involvement: "all",
          viewer: "alice",
          limit: 20,
        });
        assert.strictEqual(page.items[0]?.url, sampleMr.web_url);
        assert.deepStrictEqual(page.items[0]?.reviewRequestLogins, ["bob"]);
        assert.strictEqual(page.items[0]?.labels[0]?.color, "#abcdef");
        yield* provider.getChangeRequestPreview!(target);
        const summary = yield* provider.getChangeRequestSummary!(target);
        assert.isUndefined(summary.additions);
        assert.isUndefined(summary.changedFiles);
        const reads = () => server.sent.filter((r) => r.path.endsWith("/changes")).length;
        assert.strictEqual(reads(), 0);
        const detail = yield* provider.getChangeRequest(target);
        assert.strictEqual(detail.changedFiles, 7);
        assert.strictEqual(detail.additions, 90);
        assert.strictEqual(detail.deletions, 17);
        assert.strictEqual(detail.mergeability, "unknown");
        const diff = yield* provider.getDiff(target);
        assert.isTrue(diff.truncated);
        assert.notInclude(diff.patch, "//dev/null");
        assert.include(
          diff.patch,
          "diff --git a/src/example.ts b/src/example.ts\n--- a/src/example.ts\n+++ b/src/example.ts\n@@ -1 +1,2 @@\n-old\n+first\n+second\n",
        );
        assert.include(
          diff.patch,
          "diff --git a/new.sh b/new.sh\nnew file mode 100755\n--- /dev/null\n+++ b/new.sh\n@@",
        );
        assert.include(
          diff.patch,
          "diff --git a/gone b/gone\ndeleted file mode 100644\n--- a/gone\n+++ /dev/null\n",
        );
        assert.include(diff.patch, "diff --git a/empty b/empty\nnew file mode 100644\n");
        assert.deepStrictEqual(diff.omittedFileStats, [
          { path: "huge", additions: 80, deletions: 12 },
          { path: "hidden", additions: 7, deletions: 3 },
        ]);
        for (const path of ["old", "new"]) {
          const one = yield* provider.getDiff({ ...target, path });
          assert.strictEqual(
            one.patch,
            "diff --git a/old b/new\nold mode 120000\nnew mode 160000\nsimilarity index 100%\nrename from old\nrename to new\n",
          );
          assert.isFalse(one.truncated);
        }
        assert.strictEqual((yield* provider.getDiff({ ...target, path: "/dev/null" })).patch, "");
        assert.strictEqual(reads(), 1);
        yield* provider.forgetChangeRequestReads!({ repository: target.repository, number: 42 });
        yield* provider.getDiff(target);
        assert.strictEqual(reads(), 2);
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect(
    "keeps the MR readable on changes failure and retries only when diff is requested",
    () => {
      let attempts = 0;
      const server = fakeGongfeng((req) => {
        if (req.path.endsWith("/iid/42"))
          return { body: { ...sampleMr, changes_count: undefined } };
        if (++attempts === 1) return { status: 500, body: { message: "server error" } };
        return {
          body: { files_total: 17, files: [{ new_path: "file", diff: "", is_collapse: true }] },
        };
      });
      return Effect.gen(function* () {
        const provider = yield* GongfengPullRequestProvider.make;
        assert.strictEqual((yield* provider.getChangeRequest(target)).title, sampleMr.title);
        assert.strictEqual(attempts, 1);
        assert.isTrue((yield* provider.getDiff(target)).truncated);
        assert.strictEqual((yield* provider.getChangeRequest(target)).changedFiles, 17);
        assert.strictEqual(attempts, 2);
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect(
    "sends one JSON PUT per action with the global ID, retaining HTTP errors without replay",
    () => {
      const server = fakeGongfeng((req) => {
        if (req.method === "GET") return { body: sampleMr };
        if (req.path.endsWith("/merge"))
          return {
            status: 500,
            body: { message: "server error" },
            headers: { "x-request-id": "test-id" },
          };
        return { body: sampleMr };
      });
      return Effect.gen(function* () {
        const provider = yield* GongfengPullRequestProvider.make;
        const ref = { ...target, repository: "Team/Repo" };
        const error = yield* provider
          .runAction({
            ...ref,
            action: "merge",
            mergeMethod: "merge",
            expectedHeadSha: sampleMr.source_commit,
          })
          .pipe(Effect.flip);
        assert.include(error.detail, "HTTP 500");
        assert.include(error.detail, "server error");
        yield* provider.runAction({ ...ref, action: "close" });
        yield* provider.runAction({ ...ref, action: "reopen" });
        assert.deepStrictEqual(
          server.sent.map(({ method, path, body }) => [method, path, body]),
          [
            ["GET", "/projects/Team%2FRepo/merge_request/iid/42", undefined],
            ["PUT", "/projects/Team%2FRepo/merge_request/90042/merge", {}],
            ["PUT", "/projects/Team%2FRepo/merge_request/90042", { state_event: "close" }],
            ["PUT", "/projects/Team%2FRepo/merge_request/90042", { state_event: "reopen" }],
          ],
        );
        for (const request of server.sent.slice(1))
          assert.strictEqual(request.headers["content-type"], "application/json");
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect("reads only the existing side of v3 files and preserves errors on that side", () => {
    const server = fakeGongfeng((req) => {
      if (req.path.endsWith("/iid/42")) return { body: sampleMr };
      assert.strictEqual(req.path, "/projects/example-org%2Fexample-repo/repository/files");
      if (req.query.get("ref") === sampleMr.source_commit) {
        assert.strictEqual(req.query.get("file_path"), "a b/中.ts");
        return { body: { encoding: "base64", content: "5Lit\n5paH" } };
      }
      return { status: 404, body: { message: "missing" } };
    });
    return Effect.gen(function* () {
      const provider = yield* GongfengPullRequestProvider.make;
      const read = provider.getDiffFileContents!;
      const file = yield* read({
        ...target,
        changeType: "new",
        oldPath: "/dev/null",
        newPath: "a b/中.ts",
      });
      assert.deepStrictEqual(file, { oldContents: "", newContents: "中文" });
      const failure = yield* read({
        ...target,
        changeType: "deleted",
        oldPath: "a",
        newPath: "/dev/null",
      }).pipe(Effect.flip);
      assert.strictEqual(failure.reason, "not-found");
      assert.strictEqual(server.sent.filter((r) => r.path.endsWith("/files")).length, 2);
    }).pipe(Effect.provide(server.layer));
  });

  it.effect(
    "caches iid -> globalId, builds unified diff with overflow flag, decodes Base64 files, and rejects cross-origin redirects",
    () => {
      const server = fakeGongfeng((req) => {
        assert.strictEqual(req.redirect, "manual");
        if (req.method === "GET" && req.path === "/user") {
          return { body: { id: 101, username: "alice", name: "Alice" } };
        }
        if (
          req.method === "GET" &&
          req.path === "/projects/example-org%2Fexample-repo/merge_request/iid/42"
        ) {
          return { body: sampleMr };
        }
        if (
          req.method === "GET" &&
          req.path === "/projects/example-org%2Fexample-repo/merge_request/90042/changes"
        ) {
          return {
            body: {
              over_flow: true,
              files_total: 250,
              changes: [
                {
                  old_path: "src/app.ts",
                  new_path: "src/app.ts",
                  a_mode: "100644",
                  b_mode: "100644",
                  new_file: false,
                  renamed_file: false,
                  deleted_file: false,
                  diff: "@@ -1,2 +1,2 @@\n-const x = 1;\n+const x = 2;\n",
                },
              ],
            },
          };
        }
        if (
          req.method === "GET" &&
          req.path === "/projects/example-org%2Fexample-repo/repository/files"
        ) {
          const ref = req.query.get("ref");
          const text = ref === sampleMr.base_commit ? "const x = 1;\n" : "const x = 2;\n";
          return {
            body: {
              file_path: req.query.get("file_path"),
              encoding: "base64",
              content: Buffer.from(text, "utf8").toString("base64"),
            },
          };
        }
        if (
          req.method === "GET" &&
          req.path === "/projects/example-org%2Fexample-repo/merge_requests"
        ) {
          return {
            body: [
              sampleMr,
              {
                ...sampleMr,
                id: 90043,
                iid: 43,
                source_branch: "other/branch",
                title: "WIP: Other",
              },
            ],
            headers: { "x-next-page": "", "x-total-pages": "1", "x-total": "2" },
          };
        }
        return { status: 404, body: { message: "Not Found" } };
      });

      return Effect.gen(function* () {
        const prProvider = yield* GongfengPullRequestProvider.make;
        const scProvider = yield* GongfengSourceControlProvider.make;

        assert.deepStrictEqual(prProvider.threadCapabilities, { reply: true, resolve: false });

        const viewer = yield* prProvider.getViewer({ cwd: "/repo", host: GONGFENG_PUBLIC_HOST });
        assert.strictEqual(viewer, "alice");

        // Source control client-side exact source_branch filtering
        const byBranch = yield* scProvider.listChangeRequests({
          cwd: "/repo",
          context: {
            provider: {
              kind: definition.kind,
              name: definition.label,
              baseUrl: `https://${GONGFENG_PUBLIC_HOST}`,
            },
            remoteName: "origin",
            remoteUrl: "https://git.code.tencent.com/example-org/example-repo.git",
          },
          headSelector: "feat/demo",
          state: "open",
        });
        assert.strictEqual(byBranch.length, 1);
        assert.strictEqual(byBranch[0]?.number, 42);

        // Detail populates globalId cache
        const detail = yield* prProvider.getChangeRequest(target);
        assert.strictEqual(detail.number, 42);
        assert.strictEqual(detail.headSha, sampleMr.source_commit);
        assert.strictEqual(detail.mergeability, "mergeable");

        const iidLookupBefore = server.sent.filter((r) =>
          r.path.includes("/merge_request/iid/42"),
        ).length;

        // getDiff uses cached globalId 90042 without re-fetching iid endpoint
        const diff = yield* prProvider.getDiff(target);
        assert.isTrue(diff.truncated);
        assert.include(diff.patch, "diff --git a/src/app.ts b/src/app.ts");
        assert.include(diff.patch, "+const x = 2;");
        const iidLookupAfter = server.sent.filter((r) =>
          r.path.includes("/merge_request/iid/42"),
        ).length;
        assert.strictEqual(iidLookupAfter, iidLookupBefore);

        // getDiffFileContents Base64 decodes base and head blobs
        assert.isDefined(prProvider.getDiffFileContents);
        const contents = yield* prProvider.getDiffFileContents({
          ...target,
          changeType: "change",
          oldPath: "src/app.ts",
          newPath: "src/app.ts",
        });
        assert.strictEqual(contents.oldContents, "const x = 1;\n");
        assert.strictEqual(contents.newContents, "const x = 2;\n");

        // Redirect target sanitizer rejects cross-origin or non-/api/v3 redirects
        assert.isNull(
          GongfengApi.gongfengRedirectTarget(
            "GET",
            "https://git.code.tencent.com",
            "https://git.code.tencent.com/api/v3/user",
            {
              status: 302,
              location: "https://evil.example.com/api/v3/user",
            },
          ),
        );
        assert.isNull(
          GongfengApi.gongfengRedirectTarget(
            "GET",
            "https://git.code.tencent.com",
            "https://git.code.tencent.com/api/v3/user",
            {
              status: 302,
              location: "https://git.code.tencent.com/login",
            },
          ),
        );
        assert.strictEqual(
          GongfengApi.gongfengRedirectTarget(
            "GET",
            "https://git.code.tencent.com",
            "https://git.code.tencent.com/api/v3/user",
            {
              status: 302,
              location: "/api/v3/user?v=2",
            },
          ),
          "https://git.code.tencent.com/api/v3/user?v=2",
        );
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect(
    "stitches virtual reply threads, protects against cycles (>16 hops), and handles comment/thread/reply writes",
    () => {
      const postedBodies: Array<unknown> = [];
      const server = fakeGongfeng((req) => {
        if (
          req.method === "GET" &&
          req.path === "/projects/example-org%2Fexample-repo/merge_request/iid/42"
        ) {
          return { body: sampleMr };
        }
        if (
          req.method === "GET" &&
          req.path === "/projects/example-org%2Fexample-repo/merge_request/90042/comments"
        ) {
          return {
            body: [
              {
                id: 1,
                system: true,
                body: "assigned to alice",
                created_at: "2026-12-25T10:00:00Z",
              },
              {
                id: 10,
                body: "Check null dereference",
                file_path: "src/app.ts",
                line: 12,
                line_type: "new",
                author: { username: "bob" },
                created_at: "2026-12-25T10:01:00Z",
              },
              {
                id: 11,
                body: "> Replying to note #10\n\nFixed in latest commit.",
                author: { username: "alice" },
                created_at: "2026-12-25T10:02:00Z",
              },
              {
                id: 20,
                body: "General question",
                author: { username: "bob" },
                created_at: "2026-12-25T10:03:00Z",
              },
              {
                id: 21,
                body: "> Replying to note #20\n\nAnswered!",
                author: { username: "alice" },
                created_at: "2026-12-25T10:04:00Z",
              },
              {
                id: 30,
                parent_id: 0,
                body: "Standalone note",
                author: { username: "carol" },
                created_at: "2026-12-25T10:05:00Z",
              },
            ],
          };
        }
        if (
          req.method === "POST" &&
          req.path === "/projects/example-org%2Fexample-repo/merge_requests/90042/notes"
        ) {
          postedBodies.push(req.body);
          return {
            status: 201,
            body: { id: 999, body: (req.body as { body?: string })?.body ?? "" },
          };
        }
        return { status: 404, body: { message: "Not Found" } };
      });

      // Unit test 16-hop cycle protection directly on gongfengThreads
      const cyclicNotes = [
        { id: 100, body: "> Replying to note #101\n\nA" },
        { id: 101, body: "> Replying to note #100\n\nB" },
        { id: 102, body: "> Replying to note #102\n\nSelf loop" },
      ];
      const stitchedCycles = GongfengPullRequestProvider.gongfengThreads(cyclicNotes);
      assert.strictEqual(stitchedCycles.length, 2); // 100<-101 breaks cycle cleanly (100 attaches to 101, 101 stays root) + 102 self-loop stays root

      const deepChain = Array.from({ length: 20 }, (_, i) => ({
        id: 200 + i,
        body: i === 0 ? "root" : `> Replying to note #${200 + i - 1}\n\nhop ${i}`,
      }));
      const stitchedDeep = GongfengPullRequestProvider.gongfengThreads(deepChain);
      // Hops > 16 are rejected from chaining onto root and remain separate roots
      assert.isAbove(stitchedDeep.length, 1);

      return Effect.gen(function* () {
        const prProvider = yield* GongfengPullRequestProvider.make;
        const activity = yield* prProvider.getChangeRequestActivity(target);

        // System note excluded; inline note #10 + virtual reply #11 grouped into 1 reviewThread
        assert.strictEqual(activity.reviewThreads.length, 1);
        assert.strictEqual(activity.reviewThreads[0]?.id, "10");
        assert.strictEqual(activity.reviewThreads[0]?.path, "src/app.ts");
        assert.strictEqual(activity.reviewThreads[0]?.line, 12);
        assert.strictEqual(activity.reviewThreads[0]?.comments.length, 2);
        assert.strictEqual(activity.reviewThreads[0]?.canResolve, false);

        // Overview virtual thread #20 + #21
        assert.strictEqual(activity.overviewThreads?.length, 1);
        assert.strictEqual(activity.overviewThreads?.[0]?.id, "20");
        assert.strictEqual(activity.overviewThreads?.[0]?.comments.length, 2);

        // Standalone note #30
        assert.strictEqual(activity.comments.length, 1);
        assert.strictEqual(activity.comments[0]?.id, "30");

        // Write operations
        yield* prProvider.comment({ ...target, body: "LGTM" });
        yield* prProvider.createReviewThread({
          ...target,
          path: "src/app.ts",
          line: 5,
          side: "right",
          body: "Inline suggestion",
        });
        yield* prProvider.replyToThread({
          ...target,
          threadId: "10",
          body: "Thanks!",
        });
        const resolveErr = yield* prProvider
          .setThreadResolution({ ...target, threadId: "10", resolved: true })
          .pipe(Effect.flip);
        assert.strictEqual(resolveErr.reason, "failed");

        assert.deepStrictEqual(postedBodies, [
          { body: "LGTM" },
          { body: "Inline suggestion", path: "src/app.ts", line: "5", line_type: "new" },
          { body: "> Replying to note #10\n\nThanks!" },
        ]);
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect(
    "preserves exact page cursors without skipping page 2 and scopes forgetChangeRequestReads by host",
    () => {
      const requestedPages: Array<string> = [];
      const resolvedHosts: Array<string> = [];
      const server = fakeGongfeng((req) => {
        if (req.path === "/user") {
          return { body: { id: 101, username: "alice", name: "Alice" } };
        }
        if (req.path === "/projects/example-org%2Fexample-repo/merge_requests") {
          const page = req.query.get("page") ?? "1";
          requestedPages.push(page);
          if (page === "1") {
            return {
              headers: { "x-next-page": "2", "x-total-pages": "3" },
              body: [
                { ...sampleMr, id: 90001, iid: 1, title: "MR 1" },
                { ...sampleMr, id: 90002, iid: 2, title: "MR 2" },
              ],
            };
          }
          if (page === "2") {
            return {
              headers: { "x-next-page": "3", "x-total-pages": "3" },
              body: [
                { ...sampleMr, id: 90003, iid: 3, title: "MR 3" },
                { ...sampleMr, id: 90004, iid: 4, title: "MR 4" },
              ],
            };
          }
          return {
            headers: { "x-total-pages": "3" },
            body: [{ ...sampleMr, id: 90005, iid: 5, title: "MR 5" }],
          };
        }
        if (req.path === "/projects/example-org%2Fexample-repo/merge_request/iid/42") {
          resolvedHosts.push(req.host);
          return { body: { ...sampleMr, id: req.host === "git.woa.com" ? 80042 : 90042 } };
        }
        return { status: 404, body: { message: "Not Found" } };
      });

      return Effect.gen(function* () {
        const prProvider = yield* GongfengPullRequestProvider.make;

        const page1 = yield* prProvider.listChangeRequests({
          cwd: "/repo",
          host: GONGFENG_PUBLIC_HOST,
          repository: "example-org/example-repo",
          state: "open",
          involvement: "all",
          viewer: "alice",
          limit: 2,
        });
        assert.deepStrictEqual(
          page1.items.map((item) => item.number),
          [1, 2],
        );
        assert.strictEqual(page1.resumeAfter, "2");
        assert.deepStrictEqual(requestedPages, ["1"]);

        const page2 = yield* prProvider.listChangeRequests({
          cwd: "/repo",
          host: GONGFENG_PUBLIC_HOST,
          repository: "example-org/example-repo",
          state: "open",
          involvement: "all",
          viewer: "alice",
          limit: 2,
          cursor: {
            resumeAfter: page1.resumeAfter,
            updatedBefore: page1.items[1]!.updatedAt,
            delivered: 2,
          },
        });
        assert.deepStrictEqual(
          page2.items.map((item) => item.number),
          [3, 4],
        );
        assert.strictEqual(page2.resumeAfter, "3");
        assert.deepStrictEqual(requestedPages, ["1", "2"]);

        // Host-scoped globalId eviction: forgetting host A must not evict host B
        const api = yield* GongfengApi.GongfengApi;
        api.rememberMergeRequestGlobalId({
          host: GONGFENG_PUBLIC_HOST,
          repository: "example-org/example-repo",
          iid: 42,
          globalId: 90042,
        });
        api.rememberMergeRequestGlobalId({
          host: "git.woa.com",
          repository: "example-org/example-repo",
          iid: 42,
          globalId: 80042,
        });
        yield* (
          prProvider.forgetChangeRequestReads as (scope?: {
            readonly host?: string;
            readonly repository: string;
            readonly number?: number;
          }) => Effect.Effect<void>
        )({
          host: GONGFENG_PUBLIC_HOST,
          repository: "example-org/example-repo",
          number: 42,
        });
        const woaId = yield* api.resolveMergeRequestGlobalId({
          host: "git.woa.com",
          repository: "example-org/example-repo",
          iid: 42,
        });
        assert.strictEqual(woaId, 80042);
        assert.deepStrictEqual(resolvedHosts, []);
      }).pipe(Effect.provide(server.layer));
    },
  );
});
