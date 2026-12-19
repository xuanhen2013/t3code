// oxlint-disable effecttsgo/node-builtin-import -- Fixtures exercise real Git repositories and indexes.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import * as TeamGitSnapshot from "./TeamGitSnapshot.ts";

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();

const fixture = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "team-snapshot-" }));
  const repo = NodePath.join(root, "repo");
  const worker = NodePath.join(root, "worker");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Team Test");
  git(repo, "config", "user.email", "team@example.test");
  NodeFS.writeFileSync(NodePath.join(repo, "committed.txt"), "base\n");
  NodeFS.writeFileSync(NodePath.join(repo, "staged.txt"), "base\n");
  NodeFS.writeFileSync(NodePath.join(repo, "removed.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  git(repo, "worktree", "add", "-q", "--detach", worker, "HEAD");
  const checkout = yield* TeamGitSnapshot.freezeCheckout(repo);
  return { repo, worker, checkout };
});

describe("TeamGitSnapshot", () => {
  it.live("snapshots committed and working edits without changing the worker's index or HEAD", () =>
    Effect.gen(function* () {
      const { repo, worker, checkout } = yield* fixture;
      assert.equal(checkout.canonicalRepoRoot, repo);
      assert.equal(checkout.parentCheckoutPath, repo);
      assert.equal(checkout.branch, "main");
      assert.equal(checkout.baseHeadSha, git(repo, "rev-parse", "HEAD"));

      NodeFS.writeFileSync(NodePath.join(worker, "committed.txt"), "committed by worker\n");
      git(worker, "add", "committed.txt");
      git(worker, "commit", "-qm", "worker commit");
      NodeFS.writeFileSync(NodePath.join(worker, "staged.txt"), "staged version\n");
      git(worker, "add", "staged.txt");
      NodeFS.writeFileSync(NodePath.join(worker, "staged.txt"), "working version\n");
      NodeFS.rmSync(NodePath.join(worker, "removed.txt"));
      NodeFS.writeFileSync(NodePath.join(worker, "untracked.txt"), "new file\n");

      const head = git(worker, "rev-parse", "HEAD");
      const index = git(worker, "write-tree");
      const stagedDiff = git(worker, "diff", "--cached", "--binary");
      const unstagedDiff = git(worker, "diff", "--binary");
      const status = git(worker, "status", "--porcelain=v1", "--untracked-files=all");
      const indexPath = NodePath.resolve(worker, git(worker, "rev-parse", "--git-path", "index"));
      const indexBytes = NodeFS.readFileSync(indexPath);

      const result = yield* TeamGitSnapshot.snapshotWorker({
        checkout,
        cwd: worker,
        baseHeadSha: checkout.baseHeadSha,
        teamId: "snapshot-team",
        nodeId: "implementation",
        attempt: 1,
        writePolicy: "allow",
        allowedPaths: [],
      });

      assert.deepEqual(NodeFS.readFileSync(indexPath), indexBytes);
      assert.equal(git(repo, "rev-parse", result.ref), result.sha);
      assert.sameMembers(result.files, [
        "committed.txt",
        "staged.txt",
        "removed.txt",
        "untracked.txt",
      ]);
      assert.equal(git(repo, "show", `${result.sha}:committed.txt`), "committed by worker");
      assert.equal(git(repo, "show", `${result.sha}:staged.txt`), "working version");
      assert.equal(git(repo, "show", `${result.sha}:untracked.txt`), "new file");
      assert.notInclude(git(repo, "ls-tree", "--name-only", result.sha), "removed.txt");
      assert.equal(git(worker, "rev-parse", "HEAD"), head);
      assert.equal(git(worker, "write-tree"), index);
      assert.equal(git(worker, "diff", "--cached", "--binary"), stagedDiff);
      assert.equal(git(worker, "diff", "--binary"), unstagedDiff);
      assert.equal(git(worker, "status", "--porcelain=v1", "--untracked-files=all"), status);
      assert.equal(git(repo, "rev-parse", "HEAD"), checkout.baseHeadSha);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("rejects forbidden committed or working changes and does not change the index", () =>
    Effect.gen(function* () {
      const { repo, worker, checkout } = yield* fixture;
      NodeFS.writeFileSync(NodePath.join(worker, "committed.txt"), "worker commit\n");
      git(worker, "add", "committed.txt");
      git(worker, "commit", "-qm", "worker commit");
      const input = {
        checkout,
        cwd: worker,
        baseHeadSha: checkout.baseHeadSha,
        teamId: "policy-team",
        nodeId: "reviewer",
        attempt: 1,
        allowedPaths: [],
      } as const;

      const rejected = yield* TeamGitSnapshot.snapshotWorker({
        ...input,
        writePolicy: "reject-changes",
      }).pipe(Effect.flip);
      expect(rejected).toMatchObject({ _tag: "TeamGitError", operation: "reject-changes" });
      NodeFS.writeFileSync(NodePath.join(worker, "untracked.txt"), "working change\n");
      const head = git(worker, "rev-parse", "HEAD");
      const index = git(worker, "write-tree");
      const status = git(worker, "status", "--porcelain=v1", "--untracked-files=all");
      const outOfScope = yield* TeamGitSnapshot.snapshotWorker({
        ...input,
        writePolicy: "allow",
        allowedPaths: ["src/**"],
      }).pipe(Effect.flip);
      expect(outOfScope).toMatchObject({ _tag: "TeamGitError", operation: "allowedPaths" });

      assert.equal(git(worker, "rev-parse", "HEAD"), head);
      assert.equal(git(worker, "write-tree"), index);
      assert.equal(git(worker, "status", "--porcelain=v1", "--untracked-files=all"), status);
      assert.equal(git(repo, "rev-parse", "HEAD"), checkout.baseHeadSha);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("accepts allowed path globs but rejects out-of-scope and untracked changes", () =>
    Effect.gen(function* () {
      const { repo, worker, checkout } = yield* fixture;
      NodeFS.mkdirSync(NodePath.join(worker, "src"));
      NodeFS.writeFileSync(NodePath.join(worker, "src", "allowed.txt"), "allowed\n");
      const input = {
        checkout,
        cwd: worker,
        baseHeadSha: checkout.baseHeadSha,
        teamId: "allowed-team",
        nodeId: "coder",
        attempt: 1,
        writePolicy: "allow",
        allowedPaths: ["src/**"],
      } as const;
      const accepted = yield* TeamGitSnapshot.snapshotWorker(input);
      assert.deepEqual(accepted.files, ["src/allowed.txt"]);
      assert.equal(git(repo, "show", `${accepted.sha}:src/allowed.txt`), "allowed");
      const rejected = yield* TeamGitSnapshot.snapshotWorker({
        ...input,
        attempt: 2,
        writePolicy: "reject-changes",
        allowedPaths: [],
      }).pipe(Effect.flip);
      expect(rejected).toMatchObject({ _tag: "TeamGitError", operation: "reject-changes" });
      NodeFS.writeFileSync(NodePath.join(worker, "outside.txt"), "not allowed\n");
      const outOfScope = yield* TeamGitSnapshot.snapshotWorker({ ...input, attempt: 3 }).pipe(
        Effect.flip,
      );
      expect(outOfScope).toMatchObject({ _tag: "TeamGitError", operation: "allowedPaths" });
      assert.equal(
        git(repo, "for-each-ref", "--format=%(refname)", "refs/t3/team/allowed-team/coder"),
        accepted.ref,
      );
      assert.equal(git(worker, "rev-parse", "HEAD"), checkout.baseHeadSha);
      assert.equal(
        NodeFS.readFileSync(NodePath.join(worker, "outside.txt"), "utf8"),
        "not allowed\n",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
