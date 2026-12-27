import {
  defineSourceControlDriver,
  withOwnServices,
} from "@t3tools/source-control-core/server/driver";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { definition } from "../shared/definition.ts";
import * as GongfengApi from "./GongfengApi.ts";
import * as GongfengCredentials from "./GongfengCredentials.ts";
import * as GongfengPullRequestProvider from "./GongfengPullRequestProvider.ts";
import * as GongfengSourceControlProvider from "./GongfengSourceControlProvider.ts";

const services = GongfengApi.layer.pipe(Layer.provideMerge(GongfengCredentials.layer));

const makeInstance = Effect.all({
  sourceControl: GongfengSourceControlProvider.make,
  discovery: GongfengSourceControlProvider.makeDiscovery,
  pullRequests: GongfengPullRequestProvider.make,
});

export const driver = defineSourceControlDriver({
  kind: definition.kind,
  definition,
  make: withOwnServices(makeInstance, services),
});
