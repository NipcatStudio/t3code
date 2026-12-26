import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as NetService from "@t3tools/shared/Net";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Command from "effect/cli/Command";

import type { McpToolSession } from "../mcp/AcpMcpStdioBridge.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { threadCommand, ThreadToolSessionConnector } from "./thread.ts";

const testLayer = Layer.mergeAll(
  NodeServices.layer,
  NodeCrypto.layer,
  NetService.layer,
  ConfigProvider.layer(ConfigProvider.fromEnv({ env: { T3CODE_PORT: "3773" } })),
);

const provideToolSession = (call: McpToolSession["call"]) =>
  Effect.provideService(ThreadToolSessionConnector, () => Effect.succeed({ call }));

const makeBaseDir = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-thread-wt-path-" });
  yield* persistServerRuntimeState({
    path: path.join(baseDir, "userdata", "server-runtime.json"),
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: 3_773,
    }),
  });
  return baseDir;
});

it.effect("thread start --worktree-path maps to existing_worktree workspaceStrategy", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeBaseDir;
    const projectId = ProjectId.make("project-1");
    let capturedLaunchArgs: Record<string, unknown> | undefined;

    yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      projectId,
      "Investigate changes",
      "--worktree-path",
      "/worktrees/feature-a",
      "--branch",
      "feat/a",
      "--base-dir",
      baseDir,
    ]).pipe(
      provideToolSession((tool, args) => {
        if (tool === "t3_project_list") {
          return Effect.succeed({
            structuredContent: {
              projects: [{ id: projectId, title: "Main Repo", workspaceRoot: baseDir }],
              nextCursor: null,
            },
          });
        }
        if (tool === "t3_thread_launch") {
          capturedLaunchArgs = args;
          return Effect.succeed({
            structuredContent: {
              threadId: ThreadId.make("thread-wt-1"),
              projectId: args.projectId,
              runId: RunId.make("run-wt-1"),
            },
          });
        }
        return Effect.die(`unexpected ${tool} call`);
      }),
    );

    assert.deepStrictEqual(capturedLaunchArgs?.workspaceStrategy, {
      type: "existing_worktree",
      worktreePath: "/worktrees/feature-a",
      branch: "feat/a",
    });
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);

it.effect("thread start rejects combining --worktree-path with --local or --worktree", () =>
  Effect.gen(function* () {
    const baseDir = yield* makeBaseDir;
    const projectId = ProjectId.make("project-1");

    let called = false;
    const failSession = provideToolSession(() => {
      called = true;
      return Effect.die("should not call MCP when flags conflict");
    });

    const localConflict = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      projectId,
      "Hello",
      "--local",
      "--worktree-path",
      "/worktrees/feature-a",
      "--base-dir",
      baseDir,
    ]).pipe(failSession, Effect.flip);
    assert.isDefined(localConflict);

    const worktreeConflict = yield* Command.runWith(threadCommand, { version: "0.0.0" })([
      "start",
      projectId,
      "Hello",
      "--worktree",
      "main",
      "--worktree-path",
      "/worktrees/feature-a",
      "--base-dir",
      baseDir,
    ]).pipe(failSession, Effect.flip);
    assert.isDefined(worktreeConflict);
    assert.isFalse(called);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
