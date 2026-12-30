import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import { expect, it } from "@effect/vitest";

import {
  normalizeBindingPath,
  resolveLocalOrcaBotBinding,
  runOrcaHandoffBridge,
} from "./OrcaBotBinding.ts";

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

      const wtNested = path.join(wt, "apps", "server");
      yield* fs.makeDirectory(wtNested, { recursive: true });
      const bySubdir = yield* resolveLocalOrcaBotBinding({
        threadId: "t-new",
        projectId: "other-proj",
        workspaceRoot: wtNested,
        bindingsPath,
      });
      expect(bySubdir.effectiveMode).toBe("bound");
      expect(bySubdir.binding?.botName).toBe("哦鲸鲸");

      const relWt = path.join(dir, "wt-rel");
      const relWtGitDir = path.join(repo, ".git", "worktrees", "wt-rel");
      yield* fs.makeDirectory(relWtGitDir, { recursive: true });
      yield* fs.makeDirectory(relWt, { recursive: true });
      yield* fs.writeFileString(
        path.join(relWt, ".git"),
        `gitdir: ${path.relative(relWt, relWtGitDir)}\n`,
      );
      yield* fs.writeFileString(path.join(relWtGitDir, "commondir"), "../..\n");
      const byRelWorktree = yield* resolveLocalOrcaBotBinding({
        threadId: "t-new",
        projectId: "other-proj",
        workspaceRoot: relWt,
        bindingsPath,
      });
      expect(byRelWorktree.effectiveMode).toBe("bound");
      expect(byRelWorktree.binding?.botName).toBe("哦鲸鲸");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("normalizes binding paths per platform without rewriting POSIX separators", () =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    expect(normalizeBindingPath(path, "/work/Repo///", false)).toBe(
      path.resolve("/work/Repo").replace(/\/+$/, ""),
    );
    expect(normalizeBindingPath(path, "Z:/Work/Repo///", true)).toContain("\\work\\repo");
    expect(normalizeBindingPath(path, "Z:/Work/Repo///", true)).not.toContain("/");
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.live("captures exitCode, stderr, and parsed JSON in runOrcaHandoffBridge", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const platform = yield* HostProcess.Platform;
    const script = yield* fs.makeTempFileScoped({ suffix: ".py" });
    yield* fs.writeFileString(
      script,
      `import sys, json
print(json.dumps({"ok": False, "error": "boom"}), flush=True)
print("stderr-detail", file=sys.stderr, flush=True)
sys.exit(2)
`,
    );
    const exec = yield* runOrcaHandoffBridge({ fs, path, spawner, platform }, "binding-get", {
      threadId: "t-1",
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown({ T3_ORCA_HANDOFF_SCRIPT: script })),
      ),
    );
    expect(exec.exitCode).toBe(2);
    expect(exec.stderr).toBe("stderr-detail");
    expect(exec.data).toEqual({ ok: false, error: "boom" });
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
