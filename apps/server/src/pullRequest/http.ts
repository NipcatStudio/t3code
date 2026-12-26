import { AuthOrchestrationReadScope } from "@t3tools/contracts/auth";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import { annotateEnvironmentRequest, requireEnvironmentScope } from "../auth/http.ts";
import { traceLocalHandlerWork } from "../cloud/traceRelayRequest.ts";
import * as PullRequestService from "./PullRequestService.ts";
import { makeReviewKitStatusProbe } from "./reviewKitStatus.ts";

// Large patches benefit from HTTP compression and flow control.
export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "pullRequests",
  Effect.fnUntraced(function* (handlers) {
    const pullRequests = yield* PullRequestService.PullRequestService;
    const reviewKit = yield* makeReviewKitStatusProbe();
    return handlers
      .handle(
        "diff",
        Effect.fn("environment.pullRequests.diff")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* pullRequests.diff(args.payload).pipe(traceLocalHandlerWork);
        }),
      )
      .handle(
        "reviewKit",
        Effect.fn("environment.pullRequests.reviewKit")(function* (args) {
          yield* annotateEnvironmentRequest(args.endpoint.identifier);
          yield* requireEnvironmentScope(AuthOrchestrationReadScope);
          return yield* reviewKit.query(args.payload.urls).pipe(traceLocalHandlerWork);
        }),
      );
  }),
);
