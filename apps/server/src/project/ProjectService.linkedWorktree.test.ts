import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { CommandId, ProjectId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as ProjectEnrichmentService from "./ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "./ProjectFaviconResolver.ts";
import * as ProjectService from "./ProjectService.ts";
import * as RepositoryIdentityResolver from "./RepositoryIdentityResolver.ts";

const layerWorkspacePaths = Layer.succeed(WorkspacePaths.WorkspacePaths, {
  normalizeWorkspaceRoot: (workspaceRoot) => Effect.succeed(workspaceRoot.replace(/[\\/]+$/u, "")),
  resolveRelativePathWithinRoot: ({ workspaceRoot, relativePath }) =>
    Effect.succeed({ absolutePath: `${workspaceRoot}/${relativePath}`, relativePath }),
});

const layerMetadata = Layer.merge(
  Layer.succeed(RepositoryIdentityResolver.RepositoryIdentityResolver, {
    resolve: () => Effect.succeed(null),
  }),
  Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
    invalidate: () => Effect.void,
    resolvePath: () => Effect.succeed(null),
  }),
);

const makeLayer = (env: NodeJS.ProcessEnv = {}) =>
  RuntimeLayer.layerProjectService.pipe(
    Layer.provideMerge(ProjectEnrichmentService.layer),
    Layer.provideMerge(layerWorkspacePaths),
    Layer.provideMerge(layerMetadata),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "project-linked-wt-" })),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    Layer.provideMerge(Layer.succeed(HostProcess.Environment, env)),
  );

const setupMainAndLinkedWorktree = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-linked-wt-fixture-" });
  const mainRepo = path.join(root, "main-repo");
  const wtMeta = path.join(mainRepo, ".git", "worktrees", "feat-branch");
  const linkedWt = path.join(root, "wt-feat-branch");

  yield* fs.makeDirectory(wtMeta, { recursive: true });
  yield* fs.writeFileString(path.join(wtMeta, "commondir"), "../..\n");
  yield* fs.makeDirectory(linkedWt, { recursive: true });
  yield* fs.writeFileString(path.join(linkedWt, ".git"), `gitdir: ${wtMeta}\n`);
  return { mainRepo, linkedWt };
});

it.effect(
  "rejects creating a project from a linked worktree when its main repo is an active project",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { mainRepo, linkedWt } = yield* setupMainAndLinkedWorktree;
        const service = yield* ProjectService.ProjectService;
        const mainId = ProjectId.make("project-main");

        yield* service.create({
          commandId: CommandId.make("cmd:create-main"),
          projectId: mainId,
          title: "Main Repo",
          workspaceRoot: mainRepo,
        });

        const err = yield* service
          .create({
            commandId: CommandId.make("cmd:create-wt"),
            projectId: ProjectId.make("project-wt"),
            title: "Worktree Duplicate",
            workspaceRoot: linkedWt,
          })
          .pipe(Effect.flip);

        assert.strictEqual(err._tag, "ProjectInvalidError");
        assert.include(err.message, mainId);
        assert.include(err.message, "--worktree-path");
      }).pipe(Effect.provide(makeLayer())),
    ),
);

it.effect(
  "allows creating a project from a linked worktree when T3_ALLOW_LINKED_WORKTREE_PROJECT=1",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { mainRepo, linkedWt } = yield* setupMainAndLinkedWorktree;
        const service = yield* ProjectService.ProjectService;

        yield* service.create({
          commandId: CommandId.make("cmd:create-main-override"),
          projectId: ProjectId.make("project-main"),
          title: "Main Repo",
          workspaceRoot: mainRepo,
        });

        const created = yield* service.create({
          commandId: CommandId.make("cmd:create-wt-override"),
          projectId: ProjectId.make("project-wt"),
          title: "Worktree Allowed",
          workspaceRoot: linkedWt,
        });
        assert.strictEqual(created.id, "project-wt");
      }).pipe(Effect.provide(makeLayer({ T3_ALLOW_LINKED_WORKTREE_PROJECT: "1" }))),
    ),
);

it.effect(
  "allows creating a project from a linked worktree when its main repo is not registered",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { linkedWt } = yield* setupMainAndLinkedWorktree;
        const service = yield* ProjectService.ProjectService;

        const created = yield* service.create({
          commandId: CommandId.make("cmd:create-orphan-wt"),
          projectId: ProjectId.make("project-wt-only"),
          title: "Standalone Worktree",
          workspaceRoot: linkedWt,
        });
        assert.strictEqual(created.id, "project-wt-only");
      }).pipe(Effect.provide(makeLayer())),
    ),
);

it.effect(
  "allows creating a project from a linked worktree when its main repo project is archived",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const { mainRepo, linkedWt } = yield* setupMainAndLinkedWorktree;
        const service = yield* ProjectService.ProjectService;
        const mainId = ProjectId.make("project-main-archived");

        yield* service.create({
          commandId: CommandId.make("cmd:create-main-to-archive"),
          projectId: mainId,
          title: "Main Repo Archived",
          workspaceRoot: mainRepo,
        });
        yield* service.update({
          commandId: CommandId.make("cmd:archive-main"),
          projectId: mainId,
          archived: true,
        });

        const created = yield* service.create({
          commandId: CommandId.make("cmd:create-wt-after-archive"),
          projectId: ProjectId.make("project-wt-after-archive"),
          title: "Worktree After Archive",
          workspaceRoot: linkedWt,
        });
        assert.strictEqual(created.id, "project-wt-after-archive");
      }).pipe(Effect.provide(makeLayer())),
    ),
);
