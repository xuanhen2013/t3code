// oxlint-disable effecttsgo/node-builtin-import -- Reserve Git's index.lock exclusively before atomically replacing the index.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import type { ProjectScript } from "@t3tools/contracts/project";
import {
  TaskLoopError,
  type TaskLoopDeliveryReceipt,
  type TaskLoopDeliveryTarget,
  type TaskLoopLocalCheckResult,
  type TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as ProcessRunner from "../processRunner.ts";
import { unsetInheritedRepositoryEnv } from "../vcs/VcsProcess.ts";
import { boundedText, giteeRemote, safeText, type CheckedGit } from "./TaskLoopEvidence.ts";
import { makeSnapshots, type ProtectionManifest } from "./TaskLoopSnapshot.ts";

export const CheckTimeout = Context.Reference<Duration.Input | null>("t3/taskLoop/CheckTimeout", {
  defaultValue: () => null,
});
const failed = TaskLoopError.redact("workspace_unavailable");
const changed = () => new TaskLoopError({ code: "workspace_changed" });

function summary(run: TaskLoopRun, sha: string) {
  const current = run.latestSnapshot!;
  const reviewers =
    run.reviewPanel
      ?.filter((entry) => entry.stage === "review" && entry.status === "succeeded")
      .map((entry) => entry.selection.model)
      .join(", ") || run.reviewerSelection!.model;
  const checks = (run.localChecks ?? []).map((check) => {
    const result = check.timedOut ? "timed out" : check.passed ? "passed" : "failed";
    return `- ${check.name} (R${check.round}): ${result} (exit ${check.exitCode})`;
  });
  const findings = (run.findings ?? []).map((finding) => {
    const resolved = finding.resolvedInRound ? ` in R${finding.resolvedInRound}` : "";
    const note = finding.dispositionNote ? ` (${finding.dispositionNote})` : "";
    return `- R${finding.round} ${finding.severity} ${finding.path}:${finding.line} ${finding.title} (${finding.disposition}${resolved})${note}`;
  });
  return safeText(
    [
      "## " + run.card!.title,
      run.card!.goal,
      "Commit: " + sha,
      "## Local checks (" +
        (run.localChecks ?? []).filter((c) => c.passed).length +
        "/" +
        checks.length +
        " passed)",
      checks.join("\n"),
      "## Diff review (R" + current.round + ")",
      reviewers,
      current.changedPaths.join(", "),
      "Findings: " + findings.length,
      findings.join("\n") || "No findings.",
    ].join("\n\n"),
  );
}

const checkHead = Effect.fn("TaskLoopDelivery.checkHead")(function* (
  git: CheckedGit,
  branch: string,
  head: string | null,
  tree?: string,
  parent?: string,
) {
  const ref = (yield* git(["symbolic-ref", "HEAD"])).stdout.replace(/\r?\n$/, "");
  const [sha, actualTree, ...parents] = (yield* git([
    "rev-parse",
    "HEAD",
    "HEAD^{tree}",
    ...(parent ? ["HEAD^@"] : []),
  ])).stdout
    .trimEnd()
    .split("\n");
  if (
    ref !== "refs/heads/" + branch ||
    !sha ||
    (head && sha !== head) ||
    (tree && actualTree !== tree) ||
    (parent && (parents.length !== 1 || parents[0] !== parent))
  )
    return yield* changed();
  return sha;
});

const localReceipt = Effect.fn("TaskLoopDelivery.localReceipt")(function* (
  run: TaskLoopRun,
  target: TaskLoopDeliveryTarget,
  branch: string,
  sha: string,
): Effect.fn.Return<TaskLoopDeliveryReceipt> {
  const snapshot = run.latestSnapshot!;
  return {
    target,
    snapshotId: snapshot.id,
    commitSha: sha,
    treeOid: snapshot.treeOid,
    branch,
    pushedRemote: null,
    prSummaryMarkdown: target === "local_commit" && !run.reviewOrigin ? null : summary(run, sha),
    completedAt: DateTime.formatIso(yield* DateTime.now),
  };
});

export const makeDelivery = Effect.gen(function* () {
  const processes = yield* ProcessRunner.ProcessRunner;
  const platform = yield* HostProcess.Platform;
  const unset = unsetInheritedRepositoryEnv(yield* HostProcess.Environment, platform);
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const snapshots = yield* makeSnapshots;

  const verifyRemote = Effect.fn("TaskLoopDelivery.verifyRemote")(function* (
    manifest: ProtectionManifest,
  ) {
    const remote = yield* giteeRemote(yield* snapshots.gitAt(manifest.root));
    if (
      !remote ||
      remote.name !== manifest.remote?.name ||
      remote.urlHash !== manifest.remote.urlHash
    )
      return yield* new TaskLoopError({ code: "gitee_remote_unavailable" });
    return remote;
  });

  const checks = Effect.fn("TaskLoopDelivery.checks")(function* (
    run: TaskLoopRun,
    projectRoot: string,
    scripts: readonly ProjectScript[],
  ) {
    const snapshot = run.latestSnapshot!;
    const accepted = new Set(run.card!.acceptance);
    const trusted = scripts.filter(
      ({ name, command }) =>
        command.trim() && (/^(?:test|typecheck|lint|check)$/i.test(name) || accepted.has(name)),
    );
    const results: TaskLoopLocalCheckResult[] = [];
    for (const script of trusted) {
      const start = yield* Clock.currentTimeMillis;
      let tail = Buffer.alloc(0);
      let clipped = false;
      const result = yield* processes
        .run({
          command: platform === "win32" ? "cmd.exe" : "/bin/sh",
          shell: true,
          args: [platform === "win32" ? script.command : "exec 2>&1\n" + script.command],
          cwd: run.worktreePath ?? projectRoot,
          env: {
            ...unset,
            ...projectScriptRuntimeEnv({
              project: { cwd: projectRoot },
              worktreePath: run.worktreePath ?? null,
            }),
          },
          timeout: yield* CheckTimeout,
          timeoutBehavior: "timedOutResult",
          outputMode: "truncate",
          maxOutputBytes: 32 * 1024,
          onStdoutChunk: (chunk) => {
            clipped ||= tail.length + chunk.length > 8192;
            tail = Buffer.concat([tail, chunk.subarray(-8192)]).subarray(-8192);
          },
        })
        .pipe(Effect.orElseSucceed(() => null));
      const timedOut = result?.timedOut ?? false;
      const exitCode = result?.code ?? null;
      const passed = !timedOut && exitCode === 0;
      const output = !result
        ? "Could not start or read local check."
        : timedOut
          ? "Local check timed out."
          : (
              (clipped
                ? tail.toString("utf8").replace(/^[^\n]*/, "[truncated]")
                : tail.toString("utf8")) +
              "\n" +
              result.stderr +
              (result.stderrTruncated ? "\n[stderr truncated]" : "")
            ).trim();
      results.push({
        id: yield* random.uuidV4(),
        name: boundedText(script.name, 640) || "check",
        command: boundedText(script.command, 2048),
        snapshotId: snapshot.id,
        round: snapshot.round,
        exitCode,
        timedOut,
        passed,
        durationMs: Math.max(0, (yield* Clock.currentTimeMillis) - start),
        outputTail: boundedText(safeText(output).slice(-4096), 4096),
      });
      if (!passed) break;
    }
    return results;
  });

  const commit = Effect.fn("TaskLoopDelivery.commit")(function* (
    run: TaskLoopRun,
    manifest: ProtectionManifest,
    target: TaskLoopDeliveryTarget,
  ): Effect.fn.Return<TaskLoopDeliveryReceipt, TaskLoopError, import("effect/Scope").Scope> {
    const snapshot = run.latestSnapshot;
    const branch = manifest.branch;
    if (
      !snapshot ||
      !branch ||
      !run.card ||
      !run.reviewerSelection ||
      !snapshot.changedPaths.length ||
      run.deliveryReceipt ||
      !run.localChecks?.some((check) => check.snapshotId === snapshot.id && check.passed) ||
      run.localChecks.some((check) => check.snapshotId === snapshot.id && !check.passed)
    )
      return yield* failed();
    const git = yield* snapshots.gitAt(manifest.root);
    const { workingPaths } = yield* snapshots.verify(manifest, run);
    if (!workingPaths.length) {
      if (run.reviewOrigin !== "branch" || !snapshot.matchesHead) return yield* changed();
      yield* checkHead(git, branch, manifest.head, snapshot.treeOid);
      return yield* localReceipt(run, target, branch, manifest.head);
    }
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-commit-" })
      .pipe(Effect.mapError(failed));
    const index = NodePath.join(dir, "index");
    const message = NodePath.join(dir, "COMMIT_EDITMSG");
    yield* fs
      .writeFileString(message, safeText(run.card.title) + "\n")
      .pipe(Effect.mapError(failed));
    yield* git(["read-tree", snapshot.treeOid], { index });
    // Hooks can outlive the service unless shutdown can interrupt their processes.
    const hook = (name: string, ...args: string[]) =>
      git(["hook", "run", "--ignore-missing", name, ...(args.length ? ["--", ...args] : [])], {
        index,
        hooks: true,
      }).pipe(Effect.interruptible);
    yield* hook("pre-commit");
    yield* hook("prepare-commit-msg", message, "message");
    yield* hook("commit-msg", message);
    if ((yield* git(["write-tree"], { index })).stdout.trim() !== snapshot.treeOid)
      return yield* changed();
    const sign =
      (yield* git(["config", "--bool", "--get", "commit.gpgsign"], {
        missing: true,
      })).stdout.trim() === "true";
    const sha = (yield* git(
      [
        "commit-tree",
        snapshot.treeOid,
        "-p",
        manifest.head,
        ...(sign ? ["-S"] : []),
        "-F",
        message,
      ],
      { index },
    )).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) return yield* failed();
    const actualIndex = (yield* git([
      "rev-parse",
      "--path-format=absolute",
      "--git-path",
      "index",
    ])).stdout.replace(/\r?\n$/, "");
    const lock = actualIndex + ".lock";
    const ref = "refs/heads/" + branch;
    let installed = false;
    // Build the post-commit index from the user's index, preserving every unrelated staged entry.
    yield* Effect.acquireUseRelease(
      Effect.tryPromise({
        try: () => NodeFSP.copyFile(actualIndex, lock, NodeFS.constants.COPYFILE_EXCL),
        catch: failed,
      }),
      () =>
        Effect.gen(function* () {
          yield* git(
            ["reset", "-q", snapshot.treeOid, "--pathspec-from-file=-", "--pathspec-file-nul"],
            {
              index: lock,
              stdin: workingPaths.join("\0") + "\0",
            },
          );
          yield* snapshots.verify(manifest, run);
          yield* checkHead(git, branch, manifest.head);
          if (target === "gitee_push") yield* verifyRemote(manifest);
          const updated = yield* git(
            ["update-ref", "-m", "task loop commit", ref, sha, manifest.head],
            {
              index,
              hooks: true,
            },
          ).pipe(Effect.interruptible, Effect.exit);
          // A reference-transaction hook can still be running after Git has moved HEAD.
          // Finish installing the matching index before propagating a shutdown interruption.
          if (
            Exit.isSuccess(updated) ||
            (Exit.hasInterrupts(updated) && (yield* Effect.isSuccess(checkHead(git, branch, sha))))
          ) {
            yield* Effect.tryPromise({
              try: () => NodeFSP.rename(lock, actualIndex),
              catch: failed,
            });
            installed = true;
          }
          return yield* updated;
        }),
      () =>
        installed
          ? Effect.void
          : Effect.tryPromise({ try: () => NodeFSP.unlink(lock), catch: failed }).pipe(
              Effect.ignore,
            ),
    );
    yield* hook("post-commit").pipe(Effect.ignore);
    yield* checkHead(git, branch, sha, snapshot.treeOid);
    return yield* localReceipt(run, target, branch, sha);
  }, Effect.scoped);

  const recoverReceipt = Effect.fn("TaskLoopDelivery.recoverReceipt")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
  ) {
    const snapshot = run.latestSnapshot;
    if (
      !manifest.branch ||
      run.branch !== manifest.branch ||
      !snapshot ||
      snapshot.truncated ||
      snapshot.incompleteReason ||
      snapshot.baseSha !== (manifest.baseSha ?? manifest.head) ||
      snapshot.headSha !== manifest.head ||
      !run.card ||
      !run.reviewerSelection
    )
      return yield* changed();
    const git = yield* snapshots.gitAt(manifest.root);
    const existing = run.reviewOrigin === "branch" && snapshot.matchesHead;
    if (existing) yield* snapshots.verify(manifest, run);
    const sha = existing
      ? yield* checkHead(git, manifest.branch, manifest.head, snapshot.treeOid)
      : yield* checkHead(git, manifest.branch, null, snapshot.treeOid, manifest.head);
    return yield* localReceipt(run, run.config.deliveryTarget, manifest.branch, sha);
  });

  const verifyReceipt = Effect.fn("TaskLoopDelivery.verifyReceipt")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
  ) {
    const receipt = run.deliveryReceipt;
    if (
      !receipt?.branch ||
      receipt.branch !== manifest.branch ||
      !receipt.commitSha ||
      !receipt.treeOid ||
      receipt.treeOid !== run.latestSnapshot?.treeOid ||
      receipt.snapshotId !== run.latestSnapshot.id
    )
      return yield* changed();
    const git = yield* snapshots.gitAt(manifest.root);
    const existing = run.reviewOrigin === "branch" && run.latestSnapshot.matchesHead;
    if (existing && receipt.commitSha !== manifest.head) return yield* changed();
    yield* checkHead(
      git,
      receipt.branch,
      receipt.commitSha,
      receipt.treeOid,
      existing ? undefined : manifest.head,
    );
    return receipt;
  });

  const push = Effect.fn("TaskLoopDelivery.push")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
  ) {
    const receipt = yield* verifyReceipt(manifest, run);
    const git = yield* snapshots.gitAt(manifest.root);
    if (receipt.target !== "gitee_push" || receipt.pushedRemote) return yield* failed();
    const remote = yield* verifyRemote(manifest);
    yield* git(
      [
        "-c",
        "push.followTags=false",
        "push",
        "--porcelain",
        "--no-follow-tags",
        "--recurse-submodules=no",
        "--",
        remote.name,
        receipt.commitSha + ":refs/heads/" + receipt.branch,
      ],
      { hooks: true },
    ).pipe(Effect.interruptible);
    return {
      ...receipt,
      pushedRemote: remote.name,
      completedAt: DateTime.formatIso(yield* DateTime.now),
    };
  });
  return { snapshots, checks, commit, push, verifyRemote, verifyReceipt, recoverReceipt };
});
