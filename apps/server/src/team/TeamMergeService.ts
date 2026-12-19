import type { TeamIntegrationState } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { uniqueId } from "./TeamIdentity.ts";
import { withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import type { TeamArtifacts } from "./TeamArtifacts.ts";
import {
  dirtyFiles,
  filesOf,
  freezeCheckout,
  git,
  gitResult,
  safeId,
  TeamGitError,
  type FrozenCheckout,
} from "./TeamGitSnapshot.ts";

export const prepareWorktree = Effect.fn("TeamMergeService.prepareWorktree")(function* (
  checkout: FrozenCheckout,
  path: string,
  sha: string,
) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(path))) {
    yield* git(checkout.parentCheckoutPath, ["worktree", "add", "--detach", "--", path, sha]);
  }
  const actual = yield* freezeCheckout(path);
  if (
    actual.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
    actual.parentCheckoutPath === checkout.parentCheckoutPath ||
    actual.branch !== "HEAD" ||
    actual.parentCheckoutPath !== (yield* fs.realPath(path)) ||
    actual.baseHeadSha !== sha
  )
    return yield* new TeamGitError({ operation: "worktree identity" });
  return actual.parentCheckoutPath;
});

export const prepareIntegration = Effect.fn("TeamMergeService.prepareIntegration")(
  function* (input: {
    readonly checkout: FrozenCheckout;
    readonly teamId: string;
    readonly worktreePath: string;
  }): Effect.fn.Return<
    TeamIntegrationState,
    Effect.Error<ReturnType<typeof prepareWorktree>> | TeamGitError,
    Effect.Services<ReturnType<typeof prepareWorktree>>
  > {
    if (!safeId(input.teamId))
      return yield* new TeamGitError({ operation: "invalid integration ref" });
    const { baseHeadSha } = input.checkout;
    const ref = `refs/t3/team/${input.teamId}/integration`;
    const worktreePath = yield* prepareWorktree(input.checkout, input.worktreePath, baseHeadSha);
    yield* git(worktreePath, ["update-ref", ref, baseHeadSha]);
    return {
      worktreePath,
      ref,
      baseHeadSha,
      integratedSha: baseHeadSha,
      conflictedFiles: [],
      dirtyParentFiles: [],
      patchArtifactId: null,
    };
  },
);

export const writePatch = Effect.fn("TeamMergeService.writePatch")(function* (
  artifacts: TeamArtifacts["Service"],
  teamId: string,
  integration: TeamIntegrationState,
  conflict = false,
) {
  const artifactId = (yield* uniqueId) + ".patch";
  const patch = yield* git(integration.worktreePath, [
    "diff",
    "--binary",
    integration.baseHeadSha,
    ...(conflict ? [] : ["HEAD"]),
    "--",
  ]);
  yield* artifacts.write({
    teamId,
    artifactId,
    kind: conflict ? "conflicts" : "patches",
    text: patch + "\n",
  });
  return artifactId;
});

const unmerged = (cwd: string) =>
  git(cwd, ["diff", "--name-only", "--diff-filter=U", "-z"]).pipe(Effect.map(filesOf));

export const verifyIntegration = Effect.fn("TeamMergeService.verifyIntegration")(function* (
  integration: TeamIntegrationState,
) {
  const cwd = integration.worktreePath;
  const actual = yield* freezeCheckout(cwd);
  if (
    actual.branch !== "HEAD" ||
    actual.baseHeadSha !== integration.integratedSha ||
    (yield* git(cwd, ["rev-parse", integration.ref])) !== actual.baseHeadSha ||
    (yield* dirtyFiles(cwd)).length ||
    (yield* gitResult(cwd, ["rev-parse", "--verify", "--quiet", "MERGE_HEAD"])).code !== 1
  )
    return yield* new TeamGitError({ operation: "integration moved or dirty" });
  return actual.baseHeadSha;
});

export const mergeSnapshot = Effect.fn("TeamMergeService.mergeSnapshot")(function* (input: {
  readonly integration: TeamIntegrationState;
  readonly sha: string;
  readonly teamId: string;
  readonly artifacts: TeamArtifacts["Service"];
}) {
  const { integration, sha, teamId, artifacts } = input;
  const cwd = integration.worktreePath;
  const previous = integration.integratedSha ?? integration.baseHeadSha;
  const actual = yield* freezeCheckout(cwd);
  if (actual.branch !== "HEAD" || !/^[a-f0-9]{40,64}$/.test(sha))
    return yield* new TeamGitError({ operation: "invalid merge target" });
  const mergeHead = yield* gitResult(cwd, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]);
  if (mergeHead.code === 0 && mergeHead.stdout.trim() !== sha)
    return yield* new TeamGitError({ operation: "unexpected merge in progress" });
  if (mergeHead.code !== 0 && actual.baseHeadSha === previous) {
    yield* verifyIntegration(integration);
    const result = yield* gitResult(cwd, [
      "merge",
      "--no-edit",
      "--no-autostash",
      "--no-overwrite-ignore",
      "--no-verify",
      sha,
    ]);
    if (result.code !== 0 && !(yield* unmerged(cwd)).length)
      return yield* new TeamGitError({ operation: "integration merge" });
  }
  const conflictedFiles = yield* unmerged(cwd);
  if (conflictedFiles.length) {
    const patchArtifactId = yield* writePatch(artifacts, teamId, integration, true);
    return { ...integration, conflictedFiles, patchArtifactId };
  }
  // Reconcile a crash after merge but before the snapshot transaction.
  const integratedSha = yield* git(cwd, ["rev-parse", "HEAD"]);
  yield* git(cwd, ["merge-base", "--is-ancestor", previous, integratedSha]);
  yield* git(cwd, ["merge-base", "--is-ancestor", sha, integratedSha]);
  if (
    integratedSha !== previous &&
    integratedSha !== sha &&
    (yield* git(cwd, ["show", "-s", "--format=%P", integratedSha])) !== previous + " " + sha
  )
    return yield* new TeamGitError({ operation: "unexpected integration history" });
  yield* git(cwd, ["update-ref", integration.ref, integratedSha]);
  const next = { ...integration, integratedSha, conflictedFiles: [] };
  yield* verifyIntegration(next);
  return next;
});

export const resolveMerge = Effect.fn("TeamMergeService.resolveMerge")(function* (
  integration: TeamIntegrationState,
  sha: string,
) {
  const cwd = integration.worktreePath;
  if ((yield* unmerged(cwd)).length)
    return yield* new TeamGitError({ operation: "unresolved conflicts" });
  const mergeHead = yield* gitResult(cwd, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"]);
  if (mergeHead.code === 0) {
    if (
      mergeHead.stdout.trim() !== sha ||
      (yield* git(cwd, ["rev-parse", "HEAD"])) !== integration.integratedSha
    )
      return yield* new TeamGitError({ operation: "conflict target changed" });
    yield* git(cwd, ["commit", "--no-edit", "--no-verify"]);
  }
  const integratedSha = yield* git(cwd, ["rev-parse", "HEAD"]);
  if (
    (yield* git(cwd, ["show", "-s", "--format=%P", integratedSha])) !==
    integration.integratedSha + " " + sha
  )
    return yield* new TeamGitError({ operation: "unexpected resolution parents" });
  yield* git(cwd, ["update-ref", integration.ref, integratedSha]);
  const next = { ...integration, integratedSha, conflictedFiles: [], patchArtifactId: null };
  yield* verifyIntegration(next);
  return next;
});

export const publishIntegration = Effect.fn("TeamMergeService.publishIntegration")(function* <
  E,
  R,
  F,
  S,
>(input: {
  readonly checkout: FrozenCheckout;
  readonly integration: TeamIntegrationState;
  readonly assertCheckoutIdle: (cwd: string) => Effect.Effect<unknown, E, R>;
  readonly refreshStatus: (cwd: string) => Effect.Effect<unknown, F, S>;
}) {
  const { checkout, integration } = input;
  const cwd = checkout.parentCheckoutPath;
  return yield* withGitCheckoutLease(
    cwd,
    Effect.gen(function* () {
      yield* input.assertCheckoutIdle(cwd);
      const verified = yield* verifyIntegration(integration);
      const actual = yield* freezeCheckout(cwd);
      const dirtyParentFiles = yield* dirtyFiles(cwd);
      const integrationCheckout = yield* freezeCheckout(integration.worktreePath);
      if (
        integrationCheckout.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
        integrationCheckout.parentCheckoutPath === cwd ||
        integrationCheckout.baseHeadSha !== verified ||
        actual.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
        actual.parentCheckoutPath !== cwd ||
        actual.branch !== checkout.branch ||
        integration.baseHeadSha !== checkout.baseHeadSha ||
        (actual.baseHeadSha !== checkout.baseHeadSha && actual.baseHeadSha !== verified) ||
        dirtyParentFiles.length
      )
        return { status: "paused_dirty_parent" as const, dirtyParentFiles };
      yield* git(cwd, ["merge-base", "--is-ancestor", checkout.baseHeadSha, verified]);
      if (actual.baseHeadSha !== verified)
        yield* git(cwd, [
          "merge",
          "--ff-only",
          "--no-autostash",
          "--no-overwrite-ignore",
          verified,
        ]);
      if ((yield* git(cwd, ["rev-parse", "HEAD"])) !== verified)
        return yield* new TeamGitError({ operation: "published HEAD mismatch" });
      yield* input.refreshStatus(cwd);
      return { status: "completed" as const, dirtyParentFiles };
    }),
  );
});
