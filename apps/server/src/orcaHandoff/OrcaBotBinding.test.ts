import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import { expect, it } from "@effect/vitest";

import { resolveLocalOrcaBotBinding } from "./OrcaBotBinding.ts";

it.live(
  "resolves project defaults, git worktree inheritance, thread overrides, and rejects remote refs",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const dir = yield* fs.makeTempDirectoryScoped();
      const repo = path.join(dir, "repo");
      const wt = path.join(dir, "wt");
      const wtGitDir = path.join(repo, ".git", "worktrees", "wt");
      yield* fs.makeDirectory(wtGitDir, { recursive: true });
      yield* fs.makeDirectory(wt, { recursive: true });
      yield* fs.writeFileString(path.join(wt, ".git"), `gitdir: ${wtGitDir}\n`);
      yield* fs.writeFileString(path.join(wtGitDir, "commondir"), "../..\n");

      const bindingsPath = path.join(dir, "bindings.json");
      yield* fs.writeFileString(
        bindingsPath,
        JSON.stringify({
          schemaVersion: 1,
          projects: {
            "proj-1": {
              projectId: "proj-1",
              workspaceRoot: repo,
              botId: "local-whale",
              botName: "哦鲸鲸",
              laneSlug: null,
              laneName: null,
            },
          },
          threads: {
            "t-disabled": { mode: "disabled" },
            "t-override": {
              mode: "bound",
              botId: "local-mornye",
              botName: "Mornye",
              laneSlug: "orca-tools",
              laneName: "Orca",
            },
            "t-remote": {
              mode: "bound",
              botId: "kuro-pc:remote",
              botName: "大肥鱼",
            },
          },
        }),
      );

      const byProject = yield* resolveLocalOrcaBotBinding({
        threadId: "t-new",
        projectId: "proj-1",
        bindingsPath,
      });
      expect(byProject).toMatchObject({
        effectiveMode: "bound",
        threadMode: "inherit",
        source: "project",
        binding: { botId: "local-whale", botName: "哦鲸鲸", source: "project" },
      });

      const byWorktree = yield* resolveLocalOrcaBotBinding({
        threadId: "t-new",
        projectId: "other-proj",
        workspaceRoot: wt,
        bindingsPath,
      });
      expect(byWorktree.effectiveMode).toBe("bound");
      expect(byWorktree.binding?.botName).toBe("哦鲸鲸");

      const disabled = yield* resolveLocalOrcaBotBinding({
        threadId: "t-disabled",
        projectId: "proj-1",
        bindingsPath,
      });
      expect(disabled).toEqual({
        effectiveMode: "disabled",
        threadMode: "disabled",
        source: "thread",
        binding: undefined,
      });

      const override = yield* resolveLocalOrcaBotBinding({
        threadId: "t-override",
        projectId: "proj-1",
        bindingsPath,
      });
      expect(override.binding).toMatchObject({
        botId: "local-mornye",
        botName: "Mornye",
        laneSlug: "orca-tools",
        source: "thread",
      });

      const remoteFallback = yield* resolveLocalOrcaBotBinding({
        threadId: "t-remote",
        projectId: "proj-1",
        bindingsPath,
      });
      expect(remoteFallback.binding?.botId).toBe("local-whale");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("returns unbound when FileSystem service is absent", () =>
  Effect.gen(function* () {
    const res = yield* resolveLocalOrcaBotBinding({
      threadId: "t-1",
      projectId: "127a925b-3a38-4365-a2e2-ad2903b723ad",
    });
    expect(res.effectiveMode).toBe("unbound");
  }),
);
