// oxlint-disable effecttsgo/node-builtin-import -- Fixtures exercise real Git repositories and worktrees.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import * as TeamGitSnapshot from "./TeamGitSnapshot.ts";
import * as TeamMergeService from "./TeamMergeService.ts";
import * as TeamWorkspaceCleanup from "./TeamWorkspaceCleanup.ts";

const teamId = "merge-team";
const layerTest = TeamArtifacts.layer.pipe(
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-merge-" })),
  Layer.provideMerge(NodeServices.layer),
);

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();

const fixture = Effect.gen(function* () {
  const { baseDir } = yield* ServerConfig.ServerConfig;
  const artifacts = yield* TeamArtifacts.TeamArtifacts;
  const repo = NodePath.join(baseDir, "repo");
  const workerA = NodePath.join(baseDir, "worker-a");
  const workerB = NodePath.join(baseDir, "worker-b");
  const integrationPath = NodePath.join(baseDir, "integration");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Team Test");
  git(repo, "config", "user.email", "team@example.test");
  NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "base\n");
  NodeFS.writeFileSync(NodePath.join(repo, ".gitignore"), "ignored.txt\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "--detach", workerA, "HEAD");
  git(repo, "worktree", "add", "-q", "--detach", workerB, "HEAD");
  const checkout = yield* TeamGitSnapshot.freezeCheckout(repo);
  const integration = yield* TeamMergeService.prepareIntegration({
    checkout,
    teamId,
    worktreePath: integrationPath,
  });
  const makeSnapshot = (cwd: string, nodeId: string) =>
    TeamGitSnapshot.snapshotWorker({
      checkout,
      cwd,
      baseHeadSha: checkout.baseHeadSha,
      teamId,
      nodeId,
      attempt: 1,
      writePolicy: "allow",
      allowedPaths: [],
    });
  return { baseDir, repo, workerA, workerB, checkout, integration, makeSnapshot, artifacts };
});

describe("TeamMergeService", () => {
  it.live("integrates independent workers and publishes their combined result", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      NodeFS.writeFileSync(NodePath.join(f.workerA, "first.txt"), "from first\n");
      NodeFS.writeFileSync(NodePath.join(f.workerB, "second.txt"), "from second\n");
      const [first, second] = yield* Effect.all(
        [f.makeSnapshot(f.workerA, "first"), f.makeSnapshot(f.workerB, "second")],
        { concurrency: "unbounded" },
      );
      const one = yield* TeamMergeService.mergeSnapshot({
        integration: f.integration,
        sha: first.sha,
        teamId,
        artifacts: f.artifacts,
      });
      const two = yield* TeamMergeService.mergeSnapshot({
        integration: one,
        sha: second.sha,
        teamId,
        artifacts: f.artifacts,
      });
      assert.deepEqual(two.conflictedFiles, []);
      assert.isNotNull(two.integratedSha);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
      assert.equal(git(f.repo, "status", "--porcelain=v1"), "");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(two.worktreePath, "first.txt"), "utf8"),
        "from first\n",
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(two.worktreePath, "second.txt"), "utf8"),
        "from second\n",
      );

      const idleChecks: Array<string> = [];
      const refreshed: Array<string> = [];
      const result = yield* TeamMergeService.publishIntegration({
        checkout: f.checkout,
        integration: two,
        assertCheckoutIdle: (cwd) => Effect.sync(() => void idleChecks.push(cwd)),
        refreshStatus: (cwd) => Effect.sync(() => void refreshed.push(cwd)),
      });
      assert.equal(result.status, "completed");
      assert.deepEqual(result.dirtyParentFiles, []);
      assert.include(idleChecks, f.repo);
      assert.include(refreshed, f.repo);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), two.integratedSha);
      assert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "first.txt"), "utf8"), "from first\n");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.repo, "second.txt"), "utf8"),
        "from second\n",
      );
      assert.equal(git(f.repo, "status", "--porcelain=v1"), "");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("retains conflicts in the integration worktree and leaves the parent untouched", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      NodeFS.writeFileSync(NodePath.join(f.workerA, "shared.txt"), "first version\n");
      NodeFS.writeFileSync(NodePath.join(f.workerB, "shared.txt"), "second version\n");
      const [first, second] = yield* Effect.all(
        [f.makeSnapshot(f.workerA, "first"), f.makeSnapshot(f.workerB, "second")],
        { concurrency: "unbounded" },
      );
      const one = yield* TeamMergeService.mergeSnapshot({
        integration: f.integration,
        sha: first.sha,
        teamId,
        artifacts: f.artifacts,
      });
      const conflicted = yield* TeamMergeService.mergeSnapshot({
        integration: one,
        sha: second.sha,
        teamId,
        artifacts: f.artifacts,
      });
      assert.include(conflicted.conflictedFiles, "shared.txt");
      assert.include(
        git(conflicted.worktreePath, "diff", "--name-only", "--diff-filter=U"),
        "shared.txt",
      );
      const conflictText = NodeFS.readFileSync(
        NodePath.join(conflicted.worktreePath, "shared.txt"),
        "utf8",
      );
      assert.include(conflictText, "first version");
      assert.include(conflictText, "second version");
      assert.isNotNull(conflicted.patchArtifactId);
      const artifact = yield* f.artifacts.read({ teamId, artifactId: conflicted.patchArtifactId! });
      assert.equal(artifact.kind, "conflicts");
      assert.include(artifact.text, "shared.txt");
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
      assert.equal(git(f.repo, "status", "--porcelain=v1"), "");
      assert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "shared.txt"), "utf8"), "base\n");

      const unresolved = yield* TeamMergeService.resolveMerge(conflicted, second.sha).pipe(
        Effect.flip,
      );
      expect(unresolved).toMatchObject({ operation: "unresolved conflicts" });
      NodeFS.writeFileSync(NodePath.join(conflicted.worktreePath, "shared.txt"), "resolved\n");
      git(conflicted.worktreePath, "add", "shared.txt");
      const resolved = yield* TeamMergeService.resolveMerge(conflicted, second.sha);
      assert.deepEqual(resolved.conflictedFiles, []);
      assert.isNull(resolved.patchArtifactId);
      assert.notEqual(resolved.integratedSha, one.integratedSha);
      assert.equal(
        git(resolved.worktreePath, "show", "-s", "--format=%P", resolved.integratedSha!),
        `${one.integratedSha} ${second.sha}`,
      );
      assert.equal(yield* TeamMergeService.verifyIntegration(resolved), resolved.integratedSha);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
      assert.equal(NodeFS.readFileSync(NodePath.join(f.repo, "shared.txt"), "utf8"), "base\n");
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("does not publish over an active or independently advanced parent", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      NodeFS.writeFileSync(NodePath.join(f.workerA, "result.txt"), "integrated\n");
      const worker = yield* f.makeSnapshot(f.workerA, "first");
      const integration = yield* TeamMergeService.mergeSnapshot({
        integration: f.integration,
        sha: worker.sha,
        teamId,
        artifacts: f.artifacts,
      });
      const publish = (busy: boolean) =>
        TeamMergeService.publishIntegration({
          checkout: f.checkout,
          integration,
          assertCheckoutIdle: () => (busy ? Effect.fail("busy" as const) : Effect.void),
          refreshStatus: () => Effect.void,
        });

      assert.equal(yield* publish(true).pipe(Effect.flip), "busy");
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.repo, "result.txt")));

      NodeFS.writeFileSync(NodePath.join(f.repo, "parent.txt"), "independent\n");
      git(f.repo, "add", "parent.txt");
      git(f.repo, "commit", "-qm", "advance parent");
      const advanced = git(f.repo, "rev-parse", "HEAD");
      const blocked = yield* publish(false);
      assert.equal(blocked.status, "paused_dirty_parent");
      assert.deepEqual(blocked.dirtyParentFiles, []);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), advanced);
      assert.equal(git(f.repo, "status", "--porcelain=v1"), "");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.repo, "parent.txt"), "utf8"),
        "independent\n",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.repo, "result.txt")));
      assert.equal(
        yield* TeamMergeService.verifyIntegration(integration),
        integration.integratedSha,
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("pauses publication for a dirty parent and succeeds after those edits are removed", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      NodeFS.writeFileSync(NodePath.join(f.workerA, "result.txt"), "integrated\n");
      const worker = yield* f.makeSnapshot(f.workerA, "first");
      const integration = yield* TeamMergeService.mergeSnapshot({
        integration: f.integration,
        sha: worker.sha,
        teamId,
        artifacts: f.artifacts,
      });
      NodeFS.writeFileSync(NodePath.join(f.repo, "shared.txt"), "parent staged\n");
      git(f.repo, "add", "shared.txt");
      NodeFS.writeFileSync(NodePath.join(f.repo, "shared.txt"), "parent unstaged\n");
      NodeFS.writeFileSync(NodePath.join(f.repo, "parent-new.txt"), "keep this\n");
      const status = git(f.repo, "status", "--porcelain=v1", "--untracked-files=all");
      const index = git(f.repo, "write-tree");
      const publish = () =>
        TeamMergeService.publishIntegration({
          checkout: f.checkout,
          integration,
          assertCheckoutIdle: () => Effect.void,
          refreshStatus: () => Effect.void,
        });

      const paused = yield* publish();
      assert.equal(paused.status, "paused_dirty_parent");
      assert.sameMembers(paused.dirtyParentFiles, ["shared.txt", "parent-new.txt"]);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
      assert.equal(git(f.repo, "write-tree"), index);
      assert.equal(git(f.repo, "status", "--porcelain=v1", "--untracked-files=all"), status);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.repo, "shared.txt"), "utf8"),
        "parent unstaged\n",
      );
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.repo, "parent-new.txt"), "utf8"),
        "keep this\n",
      );
      assert.isFalse(NodeFS.existsSync(NodePath.join(f.repo, "result.txt")));

      git(f.repo, "restore", "--staged", "--worktree", "shared.txt");
      NodeFS.rmSync(NodePath.join(f.repo, "parent-new.txt"));
      const published = yield* publish();
      assert.equal(published.status, "completed");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.repo, "result.txt"), "utf8"),
        "integrated\n",
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("keeps dirty archived worktrees and removes them only once clean", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const changed = NodePath.join(f.workerA, "shared.txt");
      NodeFS.writeFileSync(changed, "keep worker edits\n");
      NodeFS.writeFileSync(NodePath.join(f.workerA, "new.txt"), "keep untracked too\n");
      const cleanup = () =>
        TeamWorkspaceCleanup.cleanupWorkspace({
          checkout: f.checkout,
          worktreePath: f.workerA,
          ownedRoot: f.baseDir,
          assertCheckoutIdle: () => Effect.void,
          archived: true,
        });
      assert.isFalse(yield* cleanup());
      assert.equal(NodeFS.readFileSync(changed, "utf8"), "keep worker edits\n");
      assert.equal(
        NodeFS.readFileSync(NodePath.join(f.workerA, "new.txt"), "utf8"),
        "keep untracked too\n",
      );
      assert.include(git(f.repo, "worktree", "list", "--porcelain"), f.workerA);

      git(f.workerA, "restore", "shared.txt");
      NodeFS.rmSync(NodePath.join(f.workerA, "new.txt"));
      const ignored = NodePath.join(f.workerA, "ignored.txt");
      NodeFS.writeFileSync(ignored, "keep ignored data\n");
      assert.equal(git(f.workerA, "status", "--porcelain=v1"), "");
      assert.isFalse(yield* cleanup());
      assert.equal(NodeFS.readFileSync(ignored, "utf8"), "keep ignored data\n");
      NodeFS.rmSync(ignored);
      const busy = yield* TeamWorkspaceCleanup.cleanupWorkspace({
        checkout: f.checkout,
        worktreePath: f.workerA,
        ownedRoot: f.baseDir,
        assertCheckoutIdle: () => Effect.fail("busy" as const),
        archived: true,
      });
      assert.isFalse(busy);
      assert.isTrue(NodeFS.existsSync(f.workerA));
      assert.isTrue(yield* cleanup());
      assert.isFalse(NodeFS.existsSync(f.workerA));
      assert.notInclude(git(f.repo, "worktree", "list", "--porcelain"), f.workerA);
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
    }).pipe(Effect.provide(layerTest)),
  );

  it.live("tracks managed gate output added or changed after a worktree was sealed", () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const known = NodePath.join(f.workerA, "known.txt");
      const ignored = NodePath.join(f.workerA, "ignored.txt");
      const unknown = NodePath.join(f.workerA, "unknown.txt");
      NodeFS.writeFileSync(known, "sealed result\n");
      NodeFS.writeFileSync(ignored, "sealed ignored data\n");
      const sealed = yield* TeamWorkspaceCleanup.contentStamp(f.workerA, true);
      const cleanup = () =>
        TeamWorkspaceCleanup.cleanupWorkspace({
          checkout: f.checkout,
          worktreePath: f.workerA,
          ownedRoot: f.baseDir,
          assertCheckoutIdle: () => Effect.void,
          archived: true,
          sealed,
        });

      NodeFS.writeFileSync(unknown, "later user data\n");
      assert.isFalse(yield* cleanup());
      assert.equal(NodeFS.readFileSync(unknown, "utf8"), "later user data\n");
      assert.equal(NodeFS.readFileSync(known, "utf8"), "sealed result\n");
      NodeFS.rmSync(unknown);
      NodeFS.writeFileSync(ignored, "changed ignored data\n");
      assert.isFalse(yield* cleanup());
      assert.equal(NodeFS.readFileSync(ignored, "utf8"), "changed ignored data\n");
      NodeFS.writeFileSync(ignored, "sealed ignored data\n");
      assert.isTrue(yield* cleanup());
      assert.isFalse(NodeFS.existsSync(f.workerA));
      assert.equal(git(f.repo, "rev-parse", "HEAD"), f.checkout.baseHeadSha);
    }).pipe(Effect.provide(layerTest)),
  );
});
