// oxlint-disable-next-line effecttsgo/node-builtin-import -- Git uses POSIX globs on every platform. Effect Path has no matchesGlob.
import * as NodePath from "node:path";
import type { WorkerProfile } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as ProcessRunner from "../processRunner.ts";

export class TeamGitError extends Schema.TaggedError<TeamGitError>()("TeamGitError", {
  operation: Schema.String,
}) {
  override get message() {
    return `Team Git operation failed (${this.operation}).`;
  }
}

export interface FrozenCheckout {
  readonly canonicalRepoRoot: string;
  readonly parentCheckoutPath: string;
  readonly branch: string;
  readonly baseHeadSha: string;
}

export const gitResult = Effect.fn("TeamGitSnapshot.gitResult")(function* (
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
  maxOutputBytes = 16 * 1024 * 1024,
) {
  const processRunner = yield* ProcessRunner.make();
  const result = yield* processRunner.run({
    command: "git",
    args: [
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      "-c",
      "commit.gpgSign=false",
      "-c",
      "user.name=T3 Team",
      "-c",
      "user.email=team@localhost",
      ...args,
    ],
    cwd,
    env: { LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", ...env },
    timeout: "2 minutes",
    maxOutputBytes,
  });
  if (result.stdoutInvalidUtf8 || result.stdoutTruncated || result.code === null)
    return yield* new TeamGitError({ operation: "invalid Git response" });
  return result;
});

export const git = Effect.fn("TeamGitSnapshot.git")(function* (
  cwd: string,
  args: readonly string[],
  env?: NodeJS.ProcessEnv,
) {
  const result = yield* gitResult(cwd, args, env);
  if (result.code !== 0) return yield* new TeamGitError({ operation: args[0] ?? "git" });
  return result.stdout.replace(/\n$/, "");
});

export const freezeCheckout = Effect.fn("TeamGitSnapshot.freezeCheckout")(function* (cwd: string) {
  const fs = yield* FileSystem.FileSystem;
  const parentCheckoutPath = yield* fs.realPath(yield* git(cwd, ["rev-parse", "--show-toplevel"]));
  const common = yield* fs.realPath(
    yield* git(cwd, ["rev-parse", "--path-format=absolute", "--git-common-dir"]),
  );
  const branch = yield* git(cwd, ["rev-parse", "--abbrev-ref", "HEAD"]);
  const baseHeadSha = yield* git(cwd, ["rev-parse", "--verify", "HEAD^{commit}"]);
  return {
    canonicalRepoRoot: NodePath.dirname(common),
    parentCheckoutPath,
    branch,
    baseHeadSha,
  } satisfies FrozenCheckout;
});

export const filesOf = (output: string) => output.split("\0").filter(Boolean);
export const dirtyFiles = Effect.fn("TeamGitSnapshot.dirtyFiles")(function* (
  cwd: string,
  includeIgnored = false,
) {
  const status = yield* git(cwd, [
    "status",
    "--porcelain=v1",
    "-z",
    "--no-renames",
    "--untracked-files=all",
    ...(includeIgnored ? ["--ignored=matching"] : []),
  ]);
  return filesOf(status).map((entry) => entry.slice(3));
});

export const safeId = (id: string) => /^[a-zA-Z0-9_-]{1,96}$/.test(id);

export const snapshotRef = (teamId: string, nodeId: string, attempt: number) =>
  `refs/t3/team/${teamId}/${nodeId}/${attempt}`;

const matches = (file: string, paths: readonly string[]) =>
  paths.length === 0 ||
  paths.some((raw) => {
    const pattern = raw.replace(/^\.\//, "").replace(/\/$/, "");
    return (
      pattern !== "" &&
      !pattern.includes("..") &&
      !pattern.startsWith("/") &&
      (file === pattern ||
        file.startsWith(pattern + "/") ||
        NodePath.posix.matchesGlob(file, pattern))
    );
  });

export const snapshotWorker = Effect.fn("TeamGitSnapshot.snapshotWorker")(function* (input: {
  readonly checkout: FrozenCheckout;
  readonly cwd: string;
  readonly baseHeadSha: string;
  readonly teamId: string;
  readonly nodeId: string;
  readonly attempt: number;
  readonly writePolicy: WorkerProfile["writePolicy"];
  readonly allowedPaths: readonly string[];
  readonly allowedPathsOverride?: readonly string[] | undefined;
  readonly requireChanges?: boolean;
}) {
  const { cwd, baseHeadSha, teamId, nodeId, attempt, checkout } = input;
  if (!safeId(teamId) || !safeId(nodeId) || !Number.isSafeInteger(attempt) || attempt < 1)
    return yield* new TeamGitError({ operation: "invalid snapshot ref" });
  const fs = yield* FileSystem.FileSystem;
  const actual = yield* freezeCheckout(cwd);
  if (
    actual.branch !== "HEAD" ||
    actual.parentCheckoutPath !== (yield* fs.realPath(cwd)) ||
    actual.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
    actual.parentCheckoutPath === checkout.parentCheckoutPath ||
    !/^[a-f0-9]{40,64}$/.test(baseHeadSha) ||
    (yield* git(cwd, ["ls-files", "-u", "-z"])) !== ""
  )
    return yield* new TeamGitError({ operation: "worker checkout mismatch" });
  yield* git(cwd, ["merge-base", "--is-ancestor", baseHeadSha, actual.baseHeadSha]);
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-team-index-" });
  const env = { GIT_INDEX_FILE: NodePath.join(dir, "index") };
  // Seed the temporary index from the real index. This retains even explicitly
  // staged ignored files while leaving the worker's staging area untouched.
  const index = yield* git(cwd, ["write-tree"]);
  yield* git(cwd, ["read-tree", index], env);
  yield* git(cwd, ["add", "-A", "--", "."], env);
  const tree = yield* git(cwd, ["write-tree"], env);
  const changed = (to: string) =>
    git(cwd, ["diff", "--name-only", "--no-renames", "-z", baseHeadSha, to, "--"]);
  const files = filesOf(yield* changed(tree));
  const committed = filesOf(yield* changed(actual.baseHeadSha));
  const staged = filesOf(
    yield* git(cwd, [
      "diff",
      "--cached",
      "--name-only",
      "--no-renames",
      "-z",
      actual.baseHeadSha,
      "--",
    ]),
  );
  const audited = new Set([...files, ...committed, ...staged]);
  if (input.writePolicy === "reject-changes" && audited.size)
    return yield* new TeamGitError({ operation: "reject-changes" });
  for (const file of audited) {
    if (!matches(file, input.allowedPaths) || !matches(file, input.allowedPathsOverride ?? []))
      return yield* new TeamGitError({ operation: "allowedPaths" });
  }
  if (
    (yield* git(cwd, ["rev-parse", "HEAD"])) !== actual.baseHeadSha ||
    (yield* git(cwd, ["write-tree"])) !== index
  )
    return yield* new TeamGitError({ operation: "worker HEAD changed" });
  if (input.requireChanges && !files.length)
    return yield* new TeamGitError({ operation: "no changes" });
  const ref = snapshotRef(teamId, nodeId, attempt);
  const existing = yield* gitResult(cwd, ["rev-parse", "--verify", "--quiet", ref]);
  if (existing.code === 0) {
    const sha = existing.stdout.trim();
    if (
      (yield* git(cwd, ["rev-parse", sha + "^{tree}"])) !== tree ||
      (sha !== baseHeadSha && (yield* git(cwd, ["show", "-s", "--format=%P", sha])) !== baseHeadSha)
    )
      return yield* new TeamGitError({ operation: "snapshot already sealed" });
    return { sha, ref, files };
  }
  const sha =
    files.length === 0
      ? baseHeadSha
      : yield* git(
          cwd,
          ["commit-tree", tree, "-p", baseHeadSha, "-m", `Team ${teamId} / ${nodeId} / ${attempt}`],
          env,
        );
  yield* git(cwd, ["update-ref", ref, sha, ""]);
  return { sha, ref, files };
}, Effect.scoped);
