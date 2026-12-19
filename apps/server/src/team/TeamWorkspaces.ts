import { digestText } from "./TeamIdentity.ts";
import type { TeamIntegrationState, ThreadId, Candidate, BuildGate } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { assertCheckoutIdle } from "../git/sharedCheckoutGuard.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import { WorkbenchRpcError } from "@t3tools/contracts";
import {
  freezeCheckout,
  filesOf,
  gitResult,
  snapshotWorker,
  safeId,
  snapshotRef,
  dirtyFiles,
  git,
  TeamGitError,
  type FrozenCheckout,
} from "./TeamGitSnapshot.ts";
import {
  prepareIntegration,
  prepareWorktree,
  mergeSnapshot,
  resolveMerge,
  verifyIntegration,
} from "./TeamMergeService.ts";
import * as Option from "effect/Option";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import * as Projects from "../project/ProjectService.ts";
import {
  withWorkspaceWriteReservation,
  withWorktreeRegistration,
  withGitCheckoutLease,
} from "../workspace/workspaceLease.ts";
import { gateDigest, runGate } from "./TeamGateRunner.ts";
import { cleanupWorkspace, contentStamp } from "./TeamWorkspaceCleanup.ts";
import type { TeamContext, Worker } from "./WorkerContext.ts";
const invalid = (message: string) => new WorkbenchRpcError({ code: "invalid_request", message });

type Repository = NonNullable<TeamIntegrationState["repositories"]>[number];
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const folders = yield* WorkspaceFolders.WorkspaceFolders;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const idle = (cwd: string) => assertCheckoutIdle("Team.publish", cwd, { failClosed: true });
  const stateRoot = yield* fs.realPath(stateDir);
  const owned = (teamId: string) => {
    if (!safeId(teamId)) throw invalid("Invalid workspace ID.");
    return path.join(stateRoot, "team-runs", "worktrees", teamId);
  };
  const location = (context: TeamContext, root: string, index: number) =>
    context.checkouts.length === 1
      ? root
      : path.join(root, `${index}-${path.basename(context.checkouts[index]!.parentCheckoutPath)}`);
  const freeze = Effect.fn("TeamWorkspaces.freeze")(function* (
    threadId: ThreadId,
    projectRoot: string,
  ) {
    yield* tracker.awaitWorkspaceRelease(threadId);
    if (yield* tracker.workspaceFailure(threadId))
      return yield* invalid("Parent workspace preparation failed.");
    let projection = yield* threads.getThreadRecords(threadId, ["runs"]);
    // Preparation releases the checkout hold before the run transition. Take
    // the cursor before re-reading to close the gap between read and subscribe.
    while (projection.runs.some((run) => run.status === "preparing")) {
      const afterSequence = yield* threads.getThreadEventSequence(threadId);
      projection = yield* threads.getThreadRecords(threadId, ["runs"]);
      const pending = projection.runs.find((run) => run.status === "preparing");
      if (!pending) break;
      const transition = yield* threads
        .streamStoredEventsFrom({ threadId, afterSequence, eventType: "run.updated" })
        .pipe(
          Stream.filter(
            ({ event }) =>
              event.type === "run.updated" &&
              event.payload.id === pending.id &&
              event.payload.status !== "preparing",
          ),
          Stream.runHead,
        );
      if (transition._tag === "None")
        return yield* invalid("Parent workspace preparation was interrupted.");
      projection = yield* threads.getThreadRecords(threadId, ["runs"]);
      const prepared = projection.runs.find((run) => run.id === pending.id);
      if (!prepared || ["failed", "cancelled", "interrupted"].includes(prepared.status))
        return yield* invalid("Parent workspace preparation failed.");
    }
    const { thread } = projection;
    const root = yield* fs.realPath(thread.worktreePath ?? projectRoot);
    const { folders: extra } = yield* folders.forThread({
      projectId: thread.projectId,
      worktreePath: thread.worktreePath,
    });
    const probe = yield* gitResult(root, ["rev-parse", "--is-inside-work-tree"]);
    if (probe.code !== 0 && !probe.stderr.includes("not a git repository"))
      return yield* invalid("Cannot determine repository identity.");
    if (probe.code !== 0)
      return yield* invalid("Build requires a Git checkout with a committed HEAD.");
    const paths = [
      ...(probe.code === 0 ? [root] : []),
      ...extra.filter((f) => f.isGitRepository).map((f) => f.path),
    ];
    const distinct = new Map<string, FrozenCheckout>();
    for (const cwd of paths) {
      const checkout = yield* freezeCheckout(cwd);
      const previous = distinct.get(checkout.canonicalRepoRoot);
      if (previous && previous.parentCheckoutPath !== checkout.parentCheckoutPath)
        return yield* invalid("Multiple checkouts of one repository cannot be published together.");
      distinct.set(checkout.canonicalRepoRoot, checkout);
    }
    return { root, checkouts: [...distinct.values()] };
  });
  const directory = Effect.fn("TeamWorkspaces.directory")(function* (teamId: string) {
    if (!safeId(teamId)) return yield* invalid("Invalid workspace ID.");
    let root = stateRoot;
    for (const segment of ["team-runs", "worktrees", teamId]) {
      root = path.join(root, segment);
      yield* fs.makeDirectory(root, { recursive: true, mode: 0o700 });
      if ((yield* fs.lstat(root)).type !== "Directory")
        return yield* invalid("Unsafe team checkout directory.");
    }
    return root;
  });
  const prepare = Effect.fn("TeamWorkspaces.prepare")(function* (
    teamId: string,
    context: TeamContext,
  ) {
    const root = path.join(yield* directory(teamId), "integration");
    const repos: Repository[] = [];
    let first: TeamIntegrationState | undefined;
    for (const [index, checkout] of context.checkouts.entries()) {
      const integration = yield* prepareIntegration({
        checkout,
        teamId,
        worktreePath: location(context, root, index),
      });
      first ??= integration;
      repos.push({
        root: checkout.parentCheckoutPath,
        baseHeadSha: checkout.baseHeadSha,
        integratedSha: checkout.baseHeadSha,
        published: false,
        dirtyParentFiles: [],
      });
    }
    if (!first) return null;
    return { ...first, worktreePath: root, repositories: repos };
  });
  const workerPath = (teamId: string, nodeId: string, attempt: number) => {
    if (!safeId(nodeId) || !Number.isSafeInteger(attempt) || attempt < 1)
      throw invalid("Invalid worker identity.");
    return path.join(owned(teamId), nodeId + "-" + attempt);
  };
  // Unrestricted shared nodes can reuse a clean checkout at the same integrated
  // revision. Never offer the parent or the verification checkout to a worker.
  const sharedPath = Effect.fn("TeamWorkspaces.sharedPath")(function* (
    ctx: TeamContext,
    bases: readonly string[],
    fallback: string,
  ) {
    const teamId = path.basename(path.dirname(fallback));
    if (
      !safeId(teamId) ||
      path.dirname(fallback) !== owned(teamId) ||
      bases.length !== ctx.checkouts.length
    )
      return yield* invalid("Invalid shared workspace.");
    const reusable = Object.values(ctx.workers).find(
      (worker) =>
        !worker.isolated &&
        !worker.resolver &&
        safeId(worker.nodeId) &&
        Number.isSafeInteger(worker.attempt) &&
        worker.attempt > 0 &&
        worker.cwd === workerPath(teamId, worker.nodeId, worker.attempt) &&
        worker.bases.length === bases.length &&
        worker.bases.every((base, i) => base === bases[i]),
    );
    if (!reusable) return fallback;
    for (const [i, checkout] of ctx.checkouts.entries()) {
      const cwd = location(ctx, reusable.cwd, i);
      const current = yield* freezeCheckout(cwd).pipe(Effect.option);
      if (
        current._tag === "None" ||
        current.value.parentCheckoutPath !== cwd ||
        current.value.parentCheckoutPath === checkout.parentCheckoutPath ||
        current.value.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
        current.value.baseHeadSha !== bases[i] ||
        current.value.branch !== "HEAD" ||
        (yield* dirtyFiles(cwd, true)).length
      )
        return fallback;
      yield* idle(cwd);
    }
    return reusable.cwd;
  });
  const provision = Effect.fn("TeamWorkspaces.provision")(function* (
    ctx: TeamContext,
    worker: Worker,
  ) {
    if (worker.resolver) return;
    for (const [i, checkout] of ctx.checkouts.entries()) {
      yield* prepareWorktree(checkout, location(ctx, worker.cwd, i), worker.bases[i]!);
    }
  });
  const diffStats = Effect.fn("TeamWorkspaces.diffStats")(
    function* (teamId: string, ctx: TeamContext, worker: Worker) {
      if (
        !worker.isolated ||
        worker.resolver ||
        ctx.checkouts.length !== 1 ||
        !/^[0-9a-f]{40,64}$/.test(worker.baseHeadSha)
      )
        return;
      // The sealed tree also includes untracked output. Unsuccessful attempts may have no snapshot.
      const args = ["diff", "--numstat", "--no-ext-diff", "--no-textconv", worker.baseHeadSha];
      const ref = snapshotRef(teamId, worker.nodeId, worker.attempt);
      const sealed = yield* gitResult(worker.cwd, [...args, ref, "--"]);
      const result = sealed.code === 0 ? sealed : yield* gitResult(worker.cwd, [...args, "--"]);
      if (result.code !== 0) return;
      let filesChanged = 0;
      let additions = 0;
      let deletions = 0;
      for (const line of result.stdout.split("\n")) {
        if (!line) continue;
        const counts = /^(\d+|-)\t(\d+|-)\t/.exec(line);
        if (!counts) return;
        filesChanged++;
        if (counts[1] !== "-") additions += Number(counts[1]);
        if (counts[2] !== "-") deletions += Number(counts[2]);
      }
      return { filesChanged, additions, deletions };
    },
    Effect.timeout("3 seconds"),
    Effect.orElseSucceed(() => undefined),
  );

  return { freeze, prepare, workerPath, sharedPath, provision, diffStats };
});

export type WorkspaceStamp = Effect.Success<ReturnType<typeof contentStamp>>;
const mismatch = (operation: string) => new TeamGitError({ operation });

export function verificationRequest(candidate: Candidate, cwd: string, command: BuildGate) {
  return {
    teamId: candidate.waveId,
    nodeId: candidate.id,
    sourceSha: candidate.repositories[0]!.sealedSha,
    cwd,
    command: { ...command, cwd: "worktree" as const },
  };
}

// Every path below is derived from server IDs. User-provided slice names never
// become filenames, Git refs or command arguments.
export const makeCandidates = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const artifacts = yield* TeamArtifacts.make;
  const root = yield* fs.realPath(stateDir);
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* Projects.ProjectService;
  const workflow = yield* Effect.serviceOption(GitWorkflow.GitWorkflowService);
  const folders = yield* Effect.serviceOption(TaskFolders.TaskFolders);
  const idle = Effect.fn("Candidate.idle")(function* (cwd: string) {
    if (Option.isNone(workflow) || Option.isNone(folders))
      return yield* invalid("Checkout guard unavailable.");
    yield* assertCheckoutIdle("Workbench.publish", cwd, { failClosed: true }).pipe(
      Effect.provideService(GitWorkflow.GitWorkflowService, workflow.value),
      Effect.provideService(TaskFolders.TaskFolders, folders.value),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      Effect.provideService(Projects.ProjectService, projects),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
  });
  const owned = (waveId: string) => path.join(root, "workbench", "worktrees", waveId);
  const location = (waveId: string, id: string) => path.join(owned(waveId), digestText(id));
  const freeze = Effect.fn("Candidate.freeze")(function* (cwd: string) {
    return yield* freezeCheckout(cwd).pipe(
      Effect.mapError(() =>
        invalid(
          "Workbench requires a Git checkout with a committed HEAD. No shared directory will be used.",
        ),
      ),
    );
  });
  const freezeInput = Effect.fn("Candidate.freezeInput")(function* (checkout: FrozenCheckout) {
    const cwd = checkout.parentCheckoutPath;
    const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-arena-" });
    const index = yield* git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
    const env = { GIT_INDEX_FILE: path.join(dir, "index") };
    // Even write-tree can update index metadata. Seed from a copy to retain staged ignored paths.
    if (yield* fs.exists(index)) yield* fs.copyFile(index, env.GIT_INDEX_FILE);
    if (yield* git(cwd, ["ls-files", "-u", "-z"], env))
      return yield* invalid("Resolve conflicts before including uncommitted changes.");
    yield* git(cwd, ["add", "-A", "--", "."], env);
    const tree = yield* git(cwd, ["write-tree"], env);
    const current = yield* freezeCheckout(cwd);
    if (
      current.baseHeadSha !== checkout.baseHeadSha ||
      current.branch !== checkout.branch ||
      current.parentCheckoutPath !== cwd ||
      current.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
      (yield* contentStamp(cwd)).tree !== tree
    )
      return yield* invalid("The checkout changed while capturing Arena input.");
    if (tree === (yield* git(cwd, ["rev-parse", checkout.baseHeadSha + "^{tree}"])))
      return checkout.baseHeadSha;
    return yield* git(
      cwd,
      ["commit-tree", tree, "-p", checkout.baseHeadSha, "-m", "Arena input"],
      env,
    );
  }, Effect.scoped);
  const inputRef = (waveId: string) => "refs/t3/team/" + waveId + "/input";
  const retainInput = Effect.fn("Candidate.retainInput")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    sha: string,
  ) {
    if (!safeId(waveId)) return yield* mismatch("invalid input ref");
    const cwd = checkout.parentCheckoutPath;
    const ref = inputRef(waveId);
    yield* git(cwd, ["merge-base", "--is-ancestor", checkout.baseHeadSha, sha]);
    const current = yield* gitResult(cwd, ["rev-parse", "--quiet", "--verify", ref]);
    if (current.code === 1) yield* git(cwd, ["update-ref", ref, sha, ""]);
    else if (current.code !== 0 || current.stdout.trim() !== sha)
      return yield* mismatch("input ref changed");
  });
  const prepareTree = Effect.fn("Candidate.prepare")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    id: string,
    sha: string,
    recover = false,
  ) {
    if (!safeId(waveId) || !/^[a-f0-9]{40,64}$/.test(sha))
      return yield* invalid("Invalid candidate identity.");
    let dir = root;
    for (const part of ["workbench", "worktrees", waveId]) {
      dir = path.join(dir, part);
      yield* fs.makeDirectory(dir, { recursive: true, mode: 0o700 });
      if ((yield* fs.lstat(dir)).type !== "Directory" || (yield* fs.realPath(dir)) !== dir)
        return yield* invalid("Unsafe workspace directory.");
    }
    const cwd = location(waveId, id);
    if (yield* fs.exists(cwd)) {
      if ((yield* fs.realPath(cwd)) !== cwd || (yield* fs.lstat(cwd)).type !== "Directory")
        return yield* invalid("Unsafe worktree path.");
      if (recover) {
        const current = yield* freezeCheckout(cwd);
        if (
          current.parentCheckoutPath !== cwd ||
          current.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
          current.branch !== "HEAD"
        )
          return yield* mismatch("checkout identity");
        yield* git(cwd, ["merge-base", "--is-ancestor", sha, current.baseHeadSha]);
        return cwd;
      }
    }
    return yield* withWorktreeRegistration(
      checkout.canonicalRepoRoot,
      prepareWorktree(checkout, cwd, sha),
    );
  });
  const validate = Effect.fn("Candidate.validate")(function* (
    checkout: FrozenCheckout,
    candidate: Candidate,
  ) {
    const repo = candidate.repositories[0];
    const cwd = checkout.parentCheckoutPath;
    if (
      !repo ||
      candidate.repositories.length !== 1 ||
      repo.repoId !== digestText(checkout.canonicalRepoRoot) ||
      (yield* git(cwd, ["rev-parse", "--verify", repo.ref + "^{commit}"])) !== repo.sealedSha
    )
      return yield* mismatch("candidate ref changed");
    yield* git(cwd, ["merge-base", "--is-ancestor", repo.baseSha, repo.sealedSha]);
    return repo;
  });
  const inspect = Effect.fn("Candidate.inspect")(function* (
    checkout: FrozenCheckout,
    candidate: Candidate,
  ) {
    const repo = yield* validate(checkout, candidate);
    const args = [
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      repo.baseSha,
      repo.sealedSha,
      "--",
    ];
    const cwd = checkout.parentCheckoutPath;
    const patch = yield* gitResult(cwd, ["diff", "--binary", ...args]);
    if (patch.code !== 0) return yield* mismatch("candidate diff");
    const stat = yield* git(cwd, ["diff", "--numstat", "-z", ...args]);
    const diffStats = { filesChanged: 0, additions: 0, deletions: 0 };
    for (const line of stat.split("\0")) {
      if (!line) continue;
      const [add, del] = line.split("\t");
      diffStats.filesChanged++;
      diffStats.additions += Number(add) || 0;
      diffStats.deletions += Number(del) || 0;
    }
    return { candidate: { ...candidate, diffStats }, body: patch.stdout };
  });
  const patchArtifactId = (candidateId: string) => "patch-" + candidateId;
  const record = Effect.fn("Candidate.record")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    attemptId: string,
    sealedSha: string,
    ref: string,
    cwd: string,
    diffBaseSha: string = checkout.baseHeadSha,
  ) {
    const id = "candidate-" + digestText(attemptId);
    const snapshot = yield* inspect(checkout, {
      id,
      waveId,
      attemptId,
      patchArtifactId: patchArtifactId(id),
      repositories: [
        {
          repoId: digestText(checkout.canonicalRepoRoot),
          baseSha: diffBaseSha,
          sealedSha,
          ref,
        },
      ],
    });
    const stamp = yield* contentStamp(cwd);
    if (stamp.tree !== (yield* git(cwd, ["rev-parse", sealedSha + "^{tree}"])))
      return yield* mismatch("files changed while sealing");
    // Only the sealed tree is disposable. Ignored worker files are not part
    // of this candidate and must be removed by their owner before reclamation.
    return { ...snapshot, stamp: { ...stamp, all: stamp.tree } };
  });
  const seal = Effect.fn("Candidate.seal")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    attemptId: string,
    baseSha: string,
    allowedPaths: readonly string[],
    diffBaseSha: string = baseSha,
  ) {
    const cwd = location(waveId, attemptId);
    if ((yield* fs.realPath(cwd)) !== cwd) return yield* mismatch("worker path changed");
    const { sha, ref } = yield* snapshotWorker({
      checkout,
      cwd,
      baseHeadSha: baseSha,
      teamId: waveId,
      nodeId: digestText(attemptId),
      attempt: 1,
      writePolicy: "allow",
      requireChanges: true,
      allowedPaths,
    });
    return yield* record(checkout, waveId, attemptId, sha, ref, cwd, diffBaseSha);
  });
  // Bind conflict repair to the exact staged result outside of conflicted
  // paths. An extra staged file cannot be smuggled into a resolution commit.
  const unchangedIndex = Effect.fn("Candidate.unchangedIndex")(function* (
    integration: TeamIntegrationState,
  ) {
    const conflicts = new Set(integration.conflictedFiles);
    const entries = filesOf(yield* git(integration.worktreePath, ["ls-files", "--stage", "-z"]));
    return digestText(
      entries.filter((entry) => !conflicts.has(entry.slice(entry.indexOf("\t") + 1))).join("\0"),
    );
  });
  const compose = Effect.fn("Candidate.compose")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    attemptId: string,
    ordered: readonly Candidate[],
    cursor?: { integration: TeamIntegrationState & { preservedIndex?: string }; index: number },
  ) {
    const cwd = yield* prepareTree(checkout, waveId, attemptId, checkout.baseHeadSha, true);
    const ref = "refs/t3/team/" + waveId + "/compose/" + digestText(attemptId);
    let integration: TeamIntegrationState = cursor?.integration ?? {
      worktreePath: cwd,
      ref,
      baseHeadSha: checkout.baseHeadSha,
      integratedSha: checkout.baseHeadSha,
      conflictedFiles: [],
      dirtyParentFiles: [],
      patchArtifactId: null,
    };
    if (integration.worktreePath !== cwd || integration.ref !== ref)
      return yield* mismatch("integration ownership");
    if (!cursor && (yield* gitResult(cwd, ["rev-parse", "--verify", "--quiet", ref])).code !== 0)
      yield* git(cwd, ["update-ref", ref, checkout.baseHeadSha, ""]);
    for (let index = cursor?.index ?? 0; index < ordered.length; index++) {
      const { sealedSha: sha } = yield* validate(checkout, ordered[index]!);
      if (integration.conflictedFiles.length) {
        if (cursor?.integration.preservedIndex !== (yield* unchangedIndex(integration)))
          return yield* mismatch("allowedPaths");
        integration = yield* resolveMerge(integration, sha);
      } else {
        integration = yield* mergeSnapshot({ integration, sha, teamId: waveId, artifacts });
      }
      if (integration.conflictedFiles.length)
        return {
          kind: "conflict" as const,
          integration: { ...integration, preservedIndex: yield* unchangedIndex(integration) },
          index,
        };
      if (index + 1 < ordered.length)
        return { kind: "progress" as const, integration, index: index + 1 };
    }
    const sha = yield* verifyIntegration(integration);
    return {
      kind: "sealed" as const,
      ...(yield* record(checkout, waveId, attemptId, sha, ref, cwd)),
    };
  });
  const verify = Effect.fn("Candidate.verify")(function* (
    checkout: FrozenCheckout,
    candidate: Candidate,
    id: string,
    command: BuildGate,
    approvedDigest: string,
    timeoutMs: number,
    onLog: (id: string, outputBytes: number) => Effect.Effect<unknown, WorkbenchRpcError>,
  ) {
    const repo = yield* validate(checkout, candidate);
    const cwd = yield* prepareTree(checkout, candidate.waveId, id, repo.sealedSha);
    const request = verificationRequest(candidate, cwd, command);
    const pristine = Effect.gen(function* () {
      const actual = yield* freezeCheckout(cwd);
      if (
        actual.branch !== "HEAD" ||
        actual.parentCheckoutPath !== cwd ||
        actual.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
        actual.baseHeadSha !== repo.sealedSha ||
        (yield* git(cwd, [
          "diff",
          "--no-ext-diff",
          "--no-textconv",
          "--name-only",
          repo.sealedSha,
          "--",
        ])) ||
        (yield* git(cwd, [
          "diff",
          "--cached",
          "--no-ext-diff",
          "--no-textconv",
          "--name-only",
          repo.sealedSha,
          "--",
        ]))
      )
        return yield* mismatch("verification checkout changed");
    });
    yield* pristine;
    if (gateDigest(request) !== approvedDigest || (yield* dirtyFiles(cwd, true)).length)
      return yield* invalid("Gate approval expired.");
    let reported = -1;
    let lastReport = 0;
    const result = yield* runGate({
      ...request,
      timeoutMs,
      artifacts,
      attempt: 1,
      grants: [{ kind: "gate_command", digest: approvedDigest }],
      onProgress: Effect.fn("Candidate.gateProgress")(function* ({
        artifactId,
        outputBytes,
        exitCode,
      }: {
        artifactId: string;
        outputBytes: number;
        exitCode?: number | undefined;
      }) {
        if (reported === outputBytes) return;
        const now = yield* Clock.currentTimeMillis;
        if (reported > 0 && exitCode === undefined && now - lastReport < 500) return;
        reported = outputBytes;
        lastReport = now;
        yield* onLog(artifactId, outputBytes);
      }),
    });
    yield* pristine;
    yield* validate(checkout, candidate);
    return { ...result, stamp: yield* contentStamp(cwd, true) };
  });
  const publish = Effect.fn("Candidate.publish")(function* <E, R>(
    checkout: FrozenCheckout,
    candidate: Candidate,
    commitIntent: Effect.Effect<boolean, E, R>,
    finish: (
      status: "parent_busy" | "patch_kept" | "parent_changed" | "published",
      current?: FrozenCheckout,
    ) => Effect.Effect<unknown, E, R>,
    recover: boolean,
    previous?: Candidate,
  ) {
    const cwd = checkout.parentCheckoutPath;
    return yield* withWorkspaceWriteReservation(
      fs,
      path,
      cwd,
      withGitCheckoutLease(
        cwd,
        Effect.gen(function* () {
          // A persisted intent is only reconciled. A later turn may now be
          // using the checkout, and the hidden ref may already have changed.
          if (recover) {
            const actual = yield* freezeCheckout(cwd).pipe(Effect.option);
            const repo = candidate.repositories[0];
            const published =
              Option.isSome(actual) &&
              repo &&
              repo.repoId === digestText(checkout.canonicalRepoRoot) &&
              actual.value.canonicalRepoRoot === checkout.canonicalRepoRoot &&
              actual.value.parentCheckoutPath === cwd &&
              actual.value.branch === checkout.branch &&
              actual.value.baseHeadSha === repo.sealedSha;
            return yield* finish(published ? "published" : "patch_kept");
          }
          if (!(yield* idle(cwd).pipe(Effect.isSuccess))) return yield* finish("parent_busy");
          const actual = yield* freezeCheckout(cwd);
          const repo = yield* validate(checkout, candidate);
          if (
            actual.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
            actual.parentCheckoutPath !== cwd ||
            actual.branch !== checkout.branch ||
            repo.baseSha !== checkout.baseHeadSha
          )
            return yield* finish("parent_changed");
          const prior = previous ? yield* validate(checkout, previous) : undefined;
          if (prior && (prior.baseSha !== repo.baseSha || previous?.waveId !== candidate.waveId))
            return yield* finish("parent_changed");
          const expected = prior?.sealedSha ?? repo.baseSha;
          if (actual.baseHeadSha !== expected) {
            if (prior) return yield* finish("parent_changed");
            const advanced =
              (yield* gitResult(cwd, [
                "merge-base",
                "--is-ancestor",
                repo.baseSha,
                actual.baseHeadSha,
              ])).code === 0;
            return yield* finish("parent_changed", advanced ? actual : undefined);
          }
          if ((yield* dirtyFiles(cwd)).length) return yield* finish("patch_kept");
          if (!(yield* commitIntent)) return;
          const before = yield* freezeCheckout(cwd);
          if (
            before.baseHeadSha !== expected ||
            before.branch !== checkout.branch ||
            before.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
            before.parentCheckoutPath !== cwd ||
            (yield* dirtyFiles(cwd)).length
          )
            return yield* finish("patch_kept");
          if (prior) {
            // A clean status can still be in the middle of a rebase or a merge.
            const gitDir = yield* git(cwd, ["rev-parse", "--absolute-git-dir"]);
            for (const operation of [
              "MERGE_HEAD",
              "REVERT_HEAD",
              "CHERRY_PICK_HEAD",
              "rebase-merge",
              "rebase-apply",
              "sequencer",
              "BISECT_LOG",
            ]) {
              if (yield* fs.exists(path.join(gitDir, operation)))
                return yield* finish("parent_busy");
            }
            // Compare-and-swap before touching the index. An external commit can win
            // the race even while we hold the server's workspace reservation.
            const ref = before.branch === "HEAD" ? "HEAD" : "refs/heads/" + before.branch;
            const moved = yield* gitResult(cwd, [
              "update-ref",
              "-m",
              "Arena: change candidate",
              ref,
              repo.baseSha,
              expected,
            ]);
            if (moved.code !== 0) return yield* finish("parent_changed");
            const ready = yield* freezeCheckout(cwd);
            if (
              ready.branch !== before.branch ||
              ready.baseHeadSha !== repo.baseSha ||
              (yield* gitResult(cwd, ["read-tree", "-m", "-u", expected, repo.baseSha])).code !== 0
            ) {
              yield* gitResult(cwd, ["update-ref", ref, expected, repo.baseSha]);
              return yield* finish("patch_kept");
            }
            const base = yield* freezeCheckout(cwd);
            if (
              base.branch !== before.branch ||
              base.baseHeadSha !== repo.baseSha ||
              (yield* dirtyFiles(cwd)).length
            )
              return yield* finish("parent_changed");
          }
          const ff = yield* gitResult(cwd, [
            "merge",
            "--ff-only",
            "--no-autostash",
            "--no-overwrite-ignore",
            repo.sealedSha,
          ]);
          const after = yield* freezeCheckout(cwd);
          if (
            prior &&
            ff.code !== 0 &&
            after.branch === checkout.branch &&
            after.baseHeadSha === repo.baseSha &&
            !(yield* dirtyFiles(cwd)).length
          )
            yield* gitResult(cwd, [
              "merge",
              "--ff-only",
              "--no-autostash",
              "--no-overwrite-ignore",
              expected,
            ]);
          return yield* finish(
            ff.code === 0 &&
              after.branch === checkout.branch &&
              after.baseHeadSha === repo.sealedSha
              ? "published"
              : "patch_kept",
          );
        }),
      ),
    );
  });
  const dispose = Effect.fn("Candidate.dispose")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    cwd: string,
    stamp?: WorkspaceStamp,
    expectedHead?: string,
  ) {
    if (!(yield* fs.exists(cwd))) return true;
    if ((!stamp && !expectedHead) || path.dirname(cwd) !== owned(waveId)) return false;
    return yield* withWorkspaceWriteReservation(
      fs,
      path,
      cwd,
      cleanupWorkspace({
        checkout,
        worktreePath: cwd,
        ownedRoot: owned(waveId),
        archived: true,
        sealed: stamp,
        expectedHead,
        assertCheckoutIdle: idle,
      }),
    );
  });
  const releaseRef = Effect.fn("Candidate.releaseRef")(function* (
    checkout: FrozenCheckout,
    candidate: Candidate,
  ) {
    for (const repo of candidate.repositories) {
      if (!repo.ref.startsWith("refs/t3/team/" + candidate.waveId + "/"))
        return yield* mismatch("foreign ref");
      const cwd = checkout.parentCheckoutPath;
      if ((yield* gitResult(cwd, ["rev-parse", "--quiet", "--verify", repo.ref])).code === 1)
        continue;
      yield* git(cwd, ["update-ref", "-d", repo.ref, repo.sealedSha]);
    }
  });
  const releaseInput = Effect.fn("Candidate.releaseInput")(function* (
    checkout: FrozenCheckout,
    waveId: string,
    sha: string,
  ) {
    if (!safeId(waveId)) return yield* mismatch("invalid input ref");
    yield* git(checkout.parentCheckoutPath, ["update-ref", "-d", inputRef(waveId), sha]);
  });
  return {
    location,
    freeze,
    freezeInput,
    retainInput,
    releaseInput,
    patchArtifactId,
    prepareTree,
    seal,
    compose,
    verify,
    inspect,
    validate,
    publish,
    dispose,
    releaseRef,
    artifacts,
  };
});
