import * as NodeDnsPromises from "node:dns/promises";
import { isTailscaleIpv4Address } from "@t3tools/tailscale";
import * as Effect from "effect/Effect";
import type { DesktopSshEnvironment } from "./DesktopSshEnvironment.ts";

// Toolbox keys SSH environments by the supplied host and user. Prefer the configured
// short name only when OpenSSH confirms it reaches the same host, port and SSH user.
export const preferGatewayAlias = Effect.fn("desktop.preferGatewayAlias")(
  function* (
    raw: string,
    ssh: Pick<typeof DesktopSshEnvironment.Service, "discoverHosts" | "resolveHost">,
    lookupIpv4 = (host: string) =>
      NodeDnsPromises.lookup(host, { family: 4 }).then(({ address }) => address),
  ) {
    const url = URL.parse(raw);
    if (
      url?.protocol !== "jetbrains:" ||
      url.host !== "gateway" ||
      url.pathname !== "/ssh/environment"
    )
      return raw;
    const params = url.searchParams;
    const host = params.get("h") ?? "";
    const user = params.get("u");
    const shortName = /^([a-z0-9][a-z0-9-]*)\.[a-z0-9-]+\.ts\.net\.?$/i.exec(host)?.[1];
    if (
      params.get("launchIde") !== "true" ||
      !params.get("ideHint") ||
      !params.get("projectHint") ||
      !shortName ||
      !user ||
      params.has("p") ||
      params.has("port") ||
      params.getAll("h").length !== 1 ||
      params.getAll("u").length !== 1
    )
      return raw;

    const hosts = yield* ssh.discoverHosts();
    const configured = hosts.find(
      (entry) => entry.source === "ssh-config" && entry.alias === shortName,
    );
    if (!configured) return raw;
    const target = yield* ssh.resolveHost(configured.alias);
    if (target.username !== user || target.port !== 22) return raw;
    if (target.hostname !== host) {
      if (!isTailscaleIpv4Address(target.hostname)) return raw;
      const address = yield* Effect.tryPromise({
        try: () => lookupIpv4(host),
        catch: () => "GatewayDnsLookupFailed" as const,
      });
      if (address !== target.hostname) return raw;
    }

    params.set("h", configured.alias);
    params.delete("u");
    return url.href;
  },
  (effect, raw) =>
    effect.pipe(
      Effect.timeout("2 seconds"),
      Effect.orElseSucceed(() => raw),
    ),
);
