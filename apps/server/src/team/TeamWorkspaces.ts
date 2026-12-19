import { digestText, uniqueId } from "./TeamIdentity.ts";
import * as Schema from "effect/Schema";
import type {
  TeamIntegrationState,
  TeamPendingAction,
  BuildRun,
  TeamDagNode,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { assertCheckoutIdle } from "../git/sharedCheckoutGuard.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import { WorkbenchRpcError } from "@t3tools/contracts";
import {
  freezeCheckout,
  gitResult,
  snapshotWorker,
  safeId,
  snapshotRef,
  dirtyFiles,
  type FrozenCheckout,
} from "./TeamGitSnapshot.ts";
import {
  prepareIntegration,
  prepareWorktree,
  mergeSnapshot,
  publishIntegration,
  resolveMerge,
  verifyIntegration,
  writePatch,
} from "./TeamMergeService.ts";
import { cleanupWorkspace } from "./TeamWorkspaceCleanup.ts";
import type { TeamContext, Worker } from "./WorkerContext.ts";
const invalid = (message: string) => new WorkbenchRpcError({ code: "invalid_request", message });

const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
type Repository = NonNullable<TeamIntegrationState["repositories"]>[number];
export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const tracker = yield* WorktreeSetupTracker.WorktreeSetupTracker;
  const folders = yield* WorkspaceFolders.WorkspaceFolders;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const artifacts = yield* TeamArtifacts.TeamArtifacts;
  const vcs = yield* VcsStatusBroadcaster.VcsStatusBroadcaster;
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
  const part = (ctx: TeamContext, all: TeamIntegrationState, i: number): TeamIntegrationState => {
    const repo = all.repositories?.[i];
    return {
      ...all,
      worktreePath: location(ctx, all.worktreePath, i),
      baseHeadSha: repo?.baseHeadSha ?? all.baseHeadSha,
      integratedSha: repo?.integratedSha ?? all.integratedSha,
    };
  };
  const update = (
    all: TeamIntegrationState,
    i: number,
    next: TeamIntegrationState,
    published = false,
  ): TeamIntegrationState => ({
    ...all,
    integratedSha: i === 0 ? next.integratedSha : all.integratedSha,
    conflictedFiles: next.conflictedFiles,
    patchArtifactId: next.patchArtifactId,
    dirtyParentFiles: next.dirtyParentFiles,
    repositories: (all.repositories ?? []).map((repo, index) =>
      index === i
        ? {
            ...repo,
            integratedSha: next.integratedSha,
            dirtyParentFiles: next.dirtyParentFiles,
            published,
          }
        : repo,
    ),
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

  const integrate = Effect.fn("TeamWorkspaces.integrate")(function* (
    run: BuildRun,
    ctx: TeamContext,
    worker: Worker,
    node: Extract<TeamDagNode, { kind: "agent" }>,
  ) {
    let all = run.integration;
    if (!all) return { integration: null, conflict: null };
    const snapshots = [];
    for (const [index, checkout] of ctx.checkouts.entries()) {
      const cwd = location(ctx, worker.cwd, index);
      yield* idle(cwd);
      const snapshot = yield* snapshotWorker({
        checkout,
        cwd,
        baseHeadSha: worker.bases[index]!,
        teamId: run.teamId,
        nodeId: worker.nodeId,
        attempt: worker.attempt,
        writePolicy: worker.profile.writePolicy,
        allowedPaths: worker.profile.allowedPaths,
        allowedPathsOverride: node.allowedPathsOverride,
      });
      snapshots.push(snapshot);
    }
    const mergeStartedAt = DateTime.formatIso(yield* DateTime.now);
    for (const [index, { sha }] of snapshots.entries()) {
      const previous = part(ctx, all, index);
      const next = yield* mergeSnapshot({
        integration: previous,
        sha,
        teamId: run.teamId,
        artifacts,
      });
      all = update(all, index, next);
      if (next.conflictedFiles.length)
        return {
          integration: all,
          mergeStartedAt,
          conflict: { index, sha, nodeId: worker.nodeId },
        };
    }
    return { integration: all, mergeStartedAt, conflict: null };
  });
  const resolve = Effect.fn("TeamWorkspaces.resolve")(function* (run: BuildRun, ctx: TeamContext) {
    if (!run.integration || !ctx.conflict) return yield* invalid("No integration conflict.");
    const { index, sha } = ctx.conflict;
    const current = part(ctx, run.integration, index);
    yield* idle(current.worktreePath);
    const next = yield* resolveMerge(current, sha);
    return update(run.integration, index, next);
  });
  const verify = Effect.fn("TeamWorkspaces.verify")(function* (
    all: TeamIntegrationState,
    ctx: TeamContext,
  ) {
    for (const i of ctx.checkouts.keys()) yield* verifyIntegration(part(ctx, all, i));
  });
  const publishAction = Effect.fn("TeamWorkspaces.publishAction")(function* (
    run: BuildRun,
    ctx: TeamContext,
    index: number,
  ) {
    const all = run.integration!;
    const checkout = ctx.checkouts[index]!;
    const current = part(ctx, all, index);
    yield* verifyIntegration(current);
    const dirtyParentFiles = yield* dirtyFiles(checkout.parentCheckoutPath);
    const digest = digestText(
      yield* encodeJson([
        "publish_checkout",
        run.teamId,
        run.reqVersion,
        checkout,
        current.integratedSha,
      ]),
    );
    const integration = update(all, index, { ...current, dirtyParentFiles });
    const action: TeamPendingAction = {
      kind: "publish_checkout",
      digest,
      actionId: "publish-" + digest,
      dirtyParentFiles,
      repositories: integration.repositories ?? [],
    };
    return { action, integration };
  });
  const publish = Effect.fn("TeamWorkspaces.publish")(function* (
    all: TeamIntegrationState,
    ctx: TeamContext,
    index: number,
  ) {
    const current = part(ctx, all, index);
    const result = yield* publishIntegration({
      checkout: ctx.checkouts[index]!,
      integration: current,
      assertCheckoutIdle: idle,
      refreshStatus: (cwd) => vcs.refreshStatus(cwd, { localOnly: true }),
    });
    return {
      integration: update(
        all,
        index,
        { ...current, dirtyParentFiles: result.dirtyParentFiles },
        result.status === "completed",
      ),
      status: result.status,
    };
  });
  const preserve = Effect.fn("TeamWorkspaces.preserve")(function* (
    run: BuildRun,
    ctx: TeamContext,
  ) {
    if (!run.integration) return null;
    const ids = yield* Effect.forEach(ctx.checkouts, (_, i) =>
      writePatch(artifacts, run.teamId, part(ctx, run.integration!, i), ctx.conflict?.index === i),
    );
    if (ids.length === 1) return { ...run.integration, patchArtifactId: ids[0]! };
    const artifactId = (yield* uniqueId) + ".json";
    yield* artifacts.write({
      teamId: run.teamId,
      kind: "reports",
      artifactId,
      text: yield* encodeJson(
        ctx.checkouts.map((checkout, i) => ({ root: checkout.parentCheckoutPath, patch: ids[i] })),
      ),
    });
    return { ...run.integration, patchArtifactId: artifactId };
  });
  const cleanup = Effect.fn("TeamWorkspaces.cleanup")(function* (run: BuildRun, ctx: TeamContext) {
    for (const worker of Object.values(ctx.workers)) {
      if (worker.resolver) continue;
      for (const [i, checkout] of ctx.checkouts.entries()) {
        yield* cleanupWorkspace({
          checkout,
          ownedRoot: owned(run.teamId),
          worktreePath: location(ctx, worker.cwd, i),
          archived: true,
          assertCheckoutIdle: idle,
        });
      }
    }
    if (
      run.integration &&
      !ctx.conflict &&
      run.integration.repositories?.every((r) => r.published)
    ) {
      for (const [i, checkout] of ctx.checkouts.entries()) {
        yield* cleanupWorkspace({
          checkout,
          ownedRoot: owned(run.teamId),
          worktreePath: location(ctx, run.integration.worktreePath, i),
          archived: true,
          assertCheckoutIdle: idle,
        });
      }
    }
  });
  return {
    freeze,
    prepare,
    workerPath,
    sharedPath,
    provision,
    diffStats,
    integrate,
    resolve,
    verify,
    publishAction,
    publish,
    preserve,
    cleanup,
    part,
  };
});
