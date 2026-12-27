import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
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
    Layer.succeed(HostProcess.Environment, options.env ?? { GONGFENG_TOKEN: "test-private-token" }),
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
    assert.isFalse(extras.has("code.example.org"));
  });
});

describe("GongfengCredentials precedence & host isolation", () => {
  it.effect("prefers settings to environment tokens and enforces host scope", () =>
    Effect.gen(function* () {
      const s1 = fakeGongfeng(() => ({ body: {} }), {
        settingsToken: "oauth2:settings-secret",
        env: { GONGFENG_TOKEN: "env-secret" },
      });
      const c1 = yield* Effect.flatMap(GongfengCredentials.GongfengCredentials, (c) =>
        c.get(GONGFENG_PUBLIC_HOST),
      ).pipe(Effect.provide(s1.layer));
      assert.strictEqual(c1.source, "settings");
      assert.strictEqual(Redacted.value(c1.token), "oauth2:settings-secret");
      assert.deepStrictEqual(GongfengCredentials.gongfengAuthHeader(Redacted.value(c1.token)), {
        authorization: "Bearer settings-secret",
      });

      const s2 = fakeGongfeng(() => ({ body: {} }), {
        env: { GONGFENG_TOKEN: "env-secret" },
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
    }),
  );
});

describe("Gongfeng origin and protocol boundaries", () => {
  it.effect("sends settings and environment credentials only to their exact HTTPS origins", () => {
    const server = fakeGongfeng(() => ({ body: {} }), {
      settingsToken: "public",
      extraHosts: "other.example,custom.example,git.code.tencent.com:8443",
      env: { GONGFENG_HOST: "https://CUSTOM.example:8443/", GONGFENG_TOKEN: "custom" },
    });
    return Effect.gen(function* () {
      const api = yield* GongfengApi.GongfengApi;
      const probe = (host: string) => api.request({ host, operation: "probe", path: "/user" });
      yield* probe("https://GIT.CODE.TENCENT.COM:443");
      yield* probe("custom.example:8443");
      for (const host of [
        "git.woa.com",
        "team.code.tencent.com",
        "other.example",
        "custom.example",
        "custom.example:8444",
        "git.code.tencent.com:8443",
        "http://git.code.tencent.com",
        "http://custom.example:8443",
        "git.code.tencent.com@other.example",
      ]) {
        yield* probe(host).pipe(Effect.flip);
      }
      assert.deepStrictEqual(
        server.sent.map((req) => [req.host, req.headers["private-token"]]),
        [
          [GONGFENG_PUBLIC_HOST, "public"],
          ["custom.example:8443", "custom"],
        ],
      );
      assert.strictEqual(
        parseGongfengChangeRequestUrl(
          new URL("https://custom.example:8443/org/repo/merge_requests/42"),
        )?.host,
        "custom.example:8443",
      );
      assert.isNull(
        parseGongfengChangeRequestUrl(
          new URL("http://git.code.tencent.com/org/repo/merge_requests/42"),
        ),
      );
    }).pipe(Effect.provide(server.layer));
  });

  it.effect("never defaults an invalid explicit environment origin to the public host", () =>
    Effect.gen(function* () {
      for (const host of [
        "",
        "http://git.code.tencent.com",
        "https://custom.example/path",
        "https://user@custom.example",
        "not a host",
      ]) {
        const server = fakeGongfeng(() => ({ body: {} }), {
          env: { GONGFENG_HOST: host, GONGFENG_TOKEN: "custom" },
        });
        const error = yield* Effect.flatMap(GongfengApi.GongfengApi, (api) =>
          api.getCurrentUser(target.host),
        ).pipe(Effect.flip, Effect.provide(server.layer));
        assert.include(error.detail, "GONGFENG_HOST");
        assert.isEmpty(server.sent);
      }
    }),
  );

  it.effect.each([404, 405])(
    "resolves the exact IID through the list and global detail after HTTP %i",
    (status) => {
      const server = fakeGongfeng((req) => {
        if (req.path.endsWith("/iid/42")) return { status, body: {} };
        if (req.path.endsWith("/merge_requests")) {
          assert.strictEqual(req.query.get("iid"), "42");
          return {
            body: [
              { iid: 41, id: 123 },
              { iid: 42, global_id: 90042 },
            ],
          };
        }
        assert.isTrue(req.path.endsWith("/merge_request/90042"));
        return { body: sampleMr };
      });
      return Effect.gen(function* () {
        const sc = yield* GongfengSourceControlProvider.make;
        const pr = yield* GongfengPullRequestProvider.make;
        assert.strictEqual(
          (yield* sc.getChangeRequest({ cwd: target.cwd, reference: sampleMr.web_url })).number,
          42,
        );
        assert.strictEqual((yield* pr.getChangeRequest(target)).title, sampleMr.title);
        assert.lengthOf(server.sent, 6);
      }).pipe(Effect.provide(server.layer));
    },
  );

  it.effect(
    "refuses mismatched or ambiguous identities before writing and never falls back on 403",
    () =>
      Effect.gen(function* () {
        for (const [status, rows, detail] of [
          [403, [], sampleMr],
          [200, [], { ...sampleMr, iid: 43 }],
          [404, [{ iid: 43, id: 90042 }], sampleMr],
          [404, [sampleMr, { ...sampleMr, id: 3 }], sampleMr],
          [405, [{ ...sampleMr, global_id: 3 }], sampleMr],
          [404, [sampleMr], { ...sampleMr, id: 3 }],
          [
            404,
            [sampleMr],
            { ...sampleMr, web_url: "https://git.code.tencent.com/team/other/merge_requests/42" },
          ],
          [404, [{ ...sampleMr, target_project_id: 1 }], { ...sampleMr, target_project_id: 2 }],
        ] as const) {
          const server = fakeGongfeng((req) =>
            req.path.endsWith("/iid/42")
              ? { status, body: detail }
              : { body: req.path.endsWith("/merge_requests") ? rows : detail },
          );
          yield* Effect.flatMap(GongfengPullRequestProvider.make, (pr) =>
            pr.comment({ ...target, body: "no" }),
          ).pipe(Effect.flip, Effect.provide(server.layer));
          assert.isTrue(server.sent.every((req) => req.method === "GET"));
          if (status === 403 || status === 200) assert.lengthOf(server.sent, 1);
        }
      }),
  );

  it.effect(
    "rejects oversized files before decoding and caps streamed changes even without Content-Length",
    () =>
      Effect.gen(function* () {
        const mib = 1024 * 1024;
        for (const [diff, response] of [
          [false, { body: { size: mib + 1, content: "YQ==" } }],
          [false, { body: { content: Buffer.alloc(mib + 1).toString("base64") } }],
          [false, { body: { encoding: "text", content: "文".repeat(400000) } }],
          [false, new Response("{}", { headers: { "content-length": String(2 * mib + 1) } })],
          [false, new Response(new Uint8Array(2 * mib + 1))],
          [true, new Response("{}", { headers: { "content-length": String(8 * mib + 1) } })],
          [
            true,
            new Response(
              new ReadableStream({
                start(controller) {
                  controller.enqueue(new Uint8Array(8 * mib));
                  controller.enqueue(new Uint8Array(1));
                  controller.close();
                },
              }),
            ),
          ],
        ] as const) {
          const server = fakeGongfeng((req) =>
            req.path.endsWith("/iid/42") ? { body: sampleMr } : response,
          );
          yield* Effect.gen(function* () {
            const pr = yield* GongfengPullRequestProvider.make;
            assert.isDefined(pr.getDiffFileContents);
            const error = diff
              ? yield* pr.getDiff(target).pipe(Effect.flip)
              : yield* pr
                  .getDiffFileContents({ ...target, changeType: "new", oldPath: "a", newPath: "a" })
                  .pipe(Effect.flip);
            assert.include(error.detail, "limit");
          }).pipe(Effect.provide(server.layer));
        }
      }),
  );

  it.effect(
    "keeps same-repository MR creation available without offering repository creation",
    () => {
      const server = fakeGongfeng((req) => {
        assert.strictEqual(req.method, "POST");
        assert.strictEqual(req.path, "/projects/example-org%2Fexample-repo/merge_requests");
        assert.deepStrictEqual(req.body, {
          source_branch: "feat/demo",
          target_branch: "main",
          title: sampleMr.title,
          description: "body",
        });
        return { body: sampleMr };
      });
      return Effect.gen(function* () {
        assert.isNull(definition.publishDescription);
        assert.isNull(definition.newRepositoryOwner());
        const fs = yield* FileSystem.FileSystem;
        const bodyFile = yield* fs.makeTempFileScoped();
        yield* fs.writeFileString(bodyFile, "body");
        const sc = yield* GongfengSourceControlProvider.make;
        const result = yield* sc.createChangeRequest({
          cwd: target.cwd,
          bodyFile,
          headSelector: "feat/demo",
          baseRefName: "main",
          title: sampleMr.title,
          context: {
            remoteName: "origin",
            remoteUrl: "https://git.code.tencent.com/example-org/example-repo.git",
            provider: {
              kind: definition.kind,
              name: definition.label,
              baseUrl: "https://git.code.tencent.com",
            },
          },
        });
        assert.strictEqual(result?.number, 42);
      }).pipe(Effect.provide(server.layer));
    },
  );
});

describe("GongfengPullRequestProvider & GongfengSourceControlProvider", () => {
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

        for (const [threadId, expected] of [
          ["10", true],
          ["20", true],
          ["11", false],
          ["999", false],
        ] as const) {
          const permissions = yield* prProvider.getViewerPermissions({ ...target, threadId });
          assert.strictEqual(permissions.threadVerified, expected);
        }
        const failed = yield* prProvider
          .replyToThread({ ...target, threadId: "999", body: "wrong MR" })
          .pipe(Effect.flip);
        assert.strictEqual(failed.reason, "not-found");
        assert.isEmpty(postedBodies);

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
