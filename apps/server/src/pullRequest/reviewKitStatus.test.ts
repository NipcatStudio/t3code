import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";

import {
  makeReviewKitStatusProbe,
  scanReviewKitMetadataFromBodies,
  validateReviewLensBaseUrl,
} from "./reviewKitStatus.ts";

function makeMockHttpLayer(handler: (url: URL) => Response | null): {
  readonly layer: Layer.Layer<HttpClient.HttpClient>;
  readonly hits: Array<string>;
} {
  const hits: Array<string> = [];
  const client = HttpClient.make((request: HttpClientRequest.HttpClientRequest) => {
    const url = new URL(request.url);
    hits.push(url.href);
    const response = handler(url);
    if (response === null) {
      return Effect.fail(
        new HttpClientError.HttpClientError({
          reason: new HttpClientError.TransportError({
            request,
            cause: new Error("ECONNREFUSED"),
          }),
        }),
      );
    }
    return Effect.succeed(HttpClientResponse.fromWeb(request, response));
  });
  return { layer: Layer.succeed(HttpClient.HttpClient, client), hits };
}

describe("reviewKitStatus", () => {
  it("validates NIPCAT_REVIEW_LENS_URL and blocks SSRF targets", () => {
    assert.strictEqual(
      validateReviewLensBaseUrl("http://127.0.0.1:8766/"),
      "http://127.0.0.1:8766",
    );
    assert.strictEqual(validateReviewLensBaseUrl("http://localhost:8780"), "http://localhost:8780");
    assert.strictEqual(
      validateReviewLensBaseUrl("https://lens.example.com/app/"),
      "https://lens.example.com/app",
    );
    assert.isNull(validateReviewLensBaseUrl("http://169.254.169.254/latest/meta-data"));
    assert.isNull(validateReviewLensBaseUrl("http://internal.corp:8766"));
    assert.isNull(validateReviewLensBaseUrl("file:///etc/passwd"));
    assert.isNull(validateReviewLensBaseUrl("https://user:pass@lens.example.com"));
  });

  it("extracts L1 envelope metadata directly from comment bodies", () => {
    const parsed = scanReviewKitMetadataFromBodies([
      "plain comment",
      '<!-- nipcat-review-kit:v1 kind="sticky" round="2" findings="3" blocking="1" openAsks="2" -->\n### Summary',
    ]);
    assert.deepStrictEqual(parsed, {
      hasMetadata: true,
      round: 2,
      findings: 3,
      blocking: 1,
      openAsks: 2,
    });
    assert.isNull(scanReviewKitMetadataFromBodies(["just a normal review comment"]));
  });

  it.effect("short-circuits offline with zero noise and caches negative health", () => {
    const mock = makeMockHttpLayer(() => null);
    return Effect.gen(function* () {
      const probe = yield* makeReviewKitStatusProbe();
      const first = yield* probe.query([
        "https://git.code.tencent.com/example-org/example-repo/merge_requests/4",
      ]);
      assert.deepStrictEqual(first, {
        available: false,
        lensEmbedBaseUrl: null,
        items: {},
      });
      const hitsAfterFirst = mock.hits.length;
      assert.strictEqual(hitsAfterFirst, 3); // 8766 -> 8780 -> 8765

      // Second call within 20s negative TTL makes 0 network requests
      const second = yield* probe.query([
        "https://git.code.tencent.com/example-org/example-repo/merge_requests/5",
      ]);
      assert.isFalse(second.available);
      assert.strictEqual(mock.hits.length, hitsAfterFirst);
    }).pipe(Effect.provide(mock.layer), Effect.provideService(HostProcess.Environment, {}));
  });

  it.effect(
    "falls back across 8766 -> 8780, distinguishes metadata vs plain PR, caches 60s, and caps at 50 URLs",
    () => {
      const withMetaUrl = "https://git.code.tencent.com/example-org/example-repo/merge_requests/4";
      const plainUrl = "https://git.code.tencent.com/example-org/example-repo/merge_requests/9";
      const mock = makeMockHttpLayer((url) => {
        if (url.origin === "http://127.0.0.1:8766") return null;
        if (url.origin === "http://127.0.0.1:8780" && url.pathname === "/api/lens/health") {
          return new Response(JSON.stringify({ ok: true, mode: "platform-lens" }), { status: 200 });
        }
        if (url.origin === "http://127.0.0.1:8780" && url.pathname === "/api/lens/mr") {
          const mr = url.searchParams.get("url");
          if (mr === withMetaUrl) {
            return new Response(
              JSON.stringify({
                ok: true,
                sticky: { round: 2 },
                findings: [
                  { id: "f1", severity: "high" },
                  { id: "f2", severity: "low" },
                ],
                asks: [
                  { id: "a1", status: "open" },
                  { id: "a2", status: "resolved" },
                ],
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ ok: true, sticky: null, findings: [], asks: [] }), {
            status: 200,
          });
        }
        return new Response("not found", { status: 404 });
      });

      return Effect.gen(function* () {
        const probe = yield* makeReviewKitStatusProbe();
        const result = yield* probe.query([withMetaUrl, plainUrl, "javascript:alert(1)"]);
        assert.isTrue(result.available);
        assert.strictEqual(result.lensEmbedBaseUrl, "http://127.0.0.1:8780");
        assert.deepStrictEqual(result.items[withMetaUrl], {
          hasMetadata: true,
          round: 2,
          findings: 2,
          blocking: 1,
          openAsks: 1,
        });
        assert.deepStrictEqual(result.items[plainUrl], { hasMetadata: false });
        assert.isUndefined(result.items["javascript:alert(1)"]);

        // Cached repeat query sends 0 new HTTP requests
        const hitsBeforeRepeat = mock.hits.length;
        const repeated = yield* probe.query([withMetaUrl, plainUrl]);
        assert.deepStrictEqual(repeated.items[withMetaUrl], result.items[withMetaUrl]);
        assert.strictEqual(mock.hits.length, hitsBeforeRepeat);

        // Batch cap at 50 URLs
        const many = Array.from(
          { length: 60 },
          (_, i) =>
            `https://git.code.tencent.com/example-org/example-repo/merge_requests/${100 + i}`,
        );
        const capped = yield* probe.query(many);
        assert.strictEqual(Object.keys(capped.items).length, 50);
      }).pipe(Effect.provide(mock.layer), Effect.provideService(HostProcess.Environment, {}));
    },
  );

  it.effect(
    "falls back to port 8765 hub /api/health + /api/sessions and rejects invalid NIPCAT_REVIEW_LENS_URL",
    () => {
      const matchedUrl = "https://git.code.tencent.com/example-org/example-repo/merge_requests/12";
      const mock = makeMockHttpLayer((url) => {
        if (url.origin === "http://127.0.0.1:8765" && url.pathname === "/api/health") {
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        }
        if (url.origin === "http://127.0.0.1:8765" && url.pathname === "/api/sessions") {
          return new Response(JSON.stringify({ sessions: [{ mrUrl: matchedUrl }] }), {
            status: 200,
          });
        }
        return null;
      });

      return Effect.gen(function* () {
        const hubProbe = yield* makeReviewKitStatusProbe();
        const hubResult = yield* hubProbe.query([
          matchedUrl,
          "https://git.code.tencent.com/example-org/example-repo/merge_requests/99",
        ]);
        assert.isTrue(hubResult.available);
        assert.strictEqual(hubResult.lensEmbedBaseUrl, "http://127.0.0.1:8765");
        assert.isTrue(hubResult.items[matchedUrl]?.hasMetadata);
        assert.isFalse(
          hubResult.items["https://git.code.tencent.com/example-org/example-repo/merge_requests/99"]
            ?.hasMetadata,
        );

        // SSRF / untrusted env override is blocked without making any network request
        const hitsBeforeSsrf = mock.hits.length;
        const ssrfProbe = yield* makeReviewKitStatusProbe().pipe(
          Effect.provideService(HostProcess.Environment, {
            NIPCAT_REVIEW_LENS_URL: "http://169.254.169.254:80",
          }),
        );
        const ssrfResult = yield* ssrfProbe.query([matchedUrl]).pipe(
          Effect.provideService(HostProcess.Environment, {
            NIPCAT_REVIEW_LENS_URL: "http://169.254.169.254:80",
          }),
        );
        assert.isFalse(ssrfResult.available);
        assert.strictEqual(mock.hits.length, hitsBeforeSsrf);
      }).pipe(Effect.provide(mock.layer), Effect.provideService(HostProcess.Environment, {}));
    },
  );
});
