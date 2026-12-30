import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { preferGatewayAlias } from "./jetBrainsGateway.ts";

const raw =
  "jetbrains://gateway/ssh/environment?h=build-node.example.ts.net&launchIde=true&ideHint=RD&projectHint=Z%3A%2FMy+Game%2FA.cpp&u=developer";
const target = { alias: "build-node", hostname: "100.64.0.1", username: "developer", port: 22 };
const ssh = {
  discoverHosts: () => Effect.succeed([{ ...target, source: "ssh-config" as const }]),
  resolveHost: (alias: string) => {
    assert.equal(alias, target.alias);
    return Effect.succeed(target);
  },
};
const lookup = async () => target.hostname;

describe("preferGatewayAlias", () => {
  it.effect("uses the SSH config identity and keeps Rider launch parameters", () =>
    Effect.gen(function* () {
      assert.equal(
        yield* preferGatewayAlias(raw, ssh, lookup),
        "jetbrains://gateway/ssh/environment?h=build-node&launchIde=true&ideHint=RD&projectHint=Z%3A%2FMy+Game%2FA.cpp",
      );
    }),
  );
  it.effect("leaves mismatched, unavailable and unconfigured targets alone", () =>
    Effect.gen(function* () {
      assert.equal(yield* preferGatewayAlias(raw, ssh, async () => "100.64.0.2"), raw);
      assert.equal(
        yield* preferGatewayAlias(raw, ssh, async () => {
          throw new Error("offline");
        }),
        raw,
      );
      assert.equal(
        yield* preferGatewayAlias(raw, { ...ssh, discoverHosts: () => Effect.succeed([]) }, lookup),
        raw,
      );
      for (const override of [{ username: "other" }, { port: 2222 }]) {
        assert.equal(
          yield* preferGatewayAlias(
            raw,
            { ...ssh, resolveHost: () => Effect.succeed({ ...target, ...override }) },
            lookup,
          ),
          raw,
        );
      }
    }),
  );
  it.effect("skips existing aliases, explicit ports and unrelated URLs", () =>
    Effect.gen(function* () {
      for (const url of [
        raw.replace("build-node.example.ts.net", "build-node"),
        raw + "&port=2222",
        raw.replace("launchIde=true", "launchIde=false"),
        raw + "&u=other",
        "https://example.com",
        "invalid",
      ]) {
        assert.equal(
          yield* preferGatewayAlias(
            url,
            { ...ssh, discoverHosts: () => Effect.die("unexpected discovery") },
            lookup,
          ),
          url,
        );
      }
    }),
  );
});
