// oxlint-disable effecttsgo/node-builtin-import -- These fixtures exercise actual Git worktrees in a temporary directory.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import * as TeamWorkspaces from "./TeamWorkspaces.ts";
import type { TeamContext, Worker } from "./WorkerContext.ts";

const threadId = ThreadId.make("thread:workspace-parent");
const projectId = ProjectId.make("project:workspace");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "test" };
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-workspaces-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const git = (cwd: string, ...args: readonly string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();

const fixture = Effect.gen(function* () {
  const { baseDir, stateDir } = yield* ServerConfig.ServerConfig;
  const repo = NodePath.join(baseDir, "repo");
  NodeFS.mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  git(repo, "config", "user.name", "Team Test");
  git(repo, "config", "user.email", "team@example.test");
  NodeFS.writeFileSync(NodePath.join(repo, "tracked.txt"), "base\n");
  git(repo, "add", ".");
  git(repo, "commit", "-qm", "base");
  const state: {
    failure: string | null;
    extras: Array<{ path: string; isGitRepository: boolean }>;
  } = {
    failure: null,
    extras: [],
  };
  const threads = {
    getThreadRecords: () => Effect.succeed({ thread: { projectId, worktreePath: null }, runs: [] }),
    getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];
  const tracker = {
    awaitWorkspaceRelease: () => Effect.void,
    workspaceFailure: () => Effect.succeed(state.failure),
  } as unknown as WorktreeSetupTracker.WorktreeSetupTracker["Service"];
  const folders = {
    forThread: () => Effect.succeed({ folders: state.extras }),
  } as unknown as WorkspaceFolders.WorkspaceFolders["Service"];
  const gitWorkflow = {
    repositoryRoot: (cwd: string) => Effect.succeed(cwd),
  } as unknown as GitWorkflowService.GitWorkflowService["Service"];
  const projects = {
    snapshot: Effect.succeed({ projects: [] }),
  } as unknown as ProjectService.ProjectService["Service"];
  const tasks = {
    find: () => Effect.succeed(null),
  } as unknown as TaskFolders.TaskFolders["Service"];
  const services = Layer.mergeAll(
    Layer.succeed(ThreadManagement.ThreadManagementService, threads),
    Layer.succeed(WorktreeSetupTracker.WorktreeSetupTracker, tracker),
    Layer.succeed(WorkspaceFolders.WorkspaceFolders, folders),
    Layer.succeed(GitWorkflowService.GitWorkflowService, gitWorkflow),
    Layer.succeed(ProjectService.ProjectService, projects),
    Layer.succeed(TaskFolders.TaskFolders, tasks),
    Layer.succeed(TeamArtifacts.TeamArtifacts, {} as TeamArtifacts.TeamArtifacts["Service"]),
    Layer.succeed(
      VcsStatusBroadcaster.VcsStatusBroadcaster,
      {} as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"],
    ),
  );
  const workspaces = yield* TeamWorkspaces.make.pipe(Effect.provide(services));
  return { repo, baseDir, stateDir, state, services, workspaces };
});

const workerFor = (cwd: string, base: string): Worker => ({
  nodeId: "build",
  attempt: 1,
  threadId: ThreadId.make("thread:worker"),
  runId: null,
  cwd,
  baseHeadSha: base,
  model,
  runtimeMode: "approval-required",
  interactionMode: "default",
  profile: {
    enabled: true,
    primary: model,
    fallbacks: [],
    workspace: "shared",
    writePolicy: "allow",
    allowedPaths: [],
    tools: { browser: false, device: false, delegate: false },
  },
  fallback: 0,
  isolated: false,
  resolver: false,
  bases: [base],
});

it.live("refuses failed preparation and multiple checkouts of the same repository", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const head = git(f.repo, "rev-parse", "HEAD");
    f.state.failure = "setup failed";
    expect(yield* f.workspaces.freeze(threadId, f.repo).pipe(Effect.flip)).toMatchObject({
      code: "invalid_request",
      message: "Parent workspace preparation failed.",
    });
    f.state.failure = null;
    f.state.extras = [{ path: f.repo, isGitRepository: true }];
    const frozen = yield* f.workspaces.freeze(threadId, f.repo);
    expect(frozen.checkouts).toHaveLength(1);
    expect(frozen.checkouts[0]).toMatchObject({ parentCheckoutPath: f.repo, baseHeadSha: head });
    const other = NodePath.join(f.baseDir, "other-checkout");
    git(f.repo, "worktree", "add", "-q", "--detach", other, "HEAD");
    f.state.extras = [{ path: other, isGitRepository: true }];
    expect(yield* f.workspaces.freeze(threadId, f.repo).pipe(Effect.flip)).toMatchObject({
      code: "invalid_request",
      message: "Multiple checkouts of one repository cannot be published together.",
    });
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(head);
    expect(git(f.repo, "status", "--porcelain=v1")).toBe("");
  }).pipe(Effect.provide(layerTest)),
);

it.live("provisions detached worker and integration trees without moving the parent", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const frozen = yield* f.workspaces.freeze(threadId, f.repo);
    const context: TeamContext = { ...frozen, workers: {}, conflict: null };
    const base = context.checkouts[0]!.baseHeadSha;
    const integration = yield* f.workspaces.prepare("team-a", context);
    if (!integration) throw new Error("Missing integration worktree");
    const cwd = f.workspaces.workerPath("team-a", "build", 1);
    const worker = workerFor(cwd, base);
    yield* f.workspaces.provision(context, worker);
    expect(integration.worktreePath).not.toBe(f.repo);
    expect(cwd).not.toBe(f.repo);
    expect(cwd).not.toBe(integration.worktreePath);
    expect(git(cwd, "rev-parse", "--abbrev-ref", "HEAD")).toBe("HEAD");
    expect(git(cwd, "rev-parse", "HEAD")).toBe(base);
    const withWorker = { ...context, workers: { [worker.threadId]: worker } };
    const fallback = f.workspaces.workerPath("team-a", "second", 1);
    expect(
      yield* f.workspaces.sharedPath(withWorker, [base], fallback).pipe(Effect.provide(f.services)),
    ).toBe(cwd);
    expect(
      yield* f.workspaces
        .sharedPath(withWorker, [], fallback)
        .pipe(Effect.provide(f.services), Effect.flip),
    ).toMatchObject({ code: "invalid_request" });
    expect(
      yield* f.workspaces
        .sharedPath(withWorker, [base], NodePath.join(f.baseDir, "outside", "worker-1"))
        .pipe(Effect.provide(f.services), Effect.flip),
    ).toMatchObject({ code: "invalid_request" });
    NodeFS.writeFileSync(NodePath.join(cwd, "local-change.txt"), "keep\n");
    expect(
      yield* f.workspaces.sharedPath(withWorker, [base], fallback).pipe(Effect.provide(f.services)),
    ).toBe(fallback);
    expect(NodeFS.readFileSync(NodePath.join(cwd, "local-change.txt"), "utf8")).toBe("keep\n");
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(base);
    expect(git(f.repo, "status", "--porcelain=v1")).toBe("");
  }).pipe(Effect.provide(layerTest)),
);

it.live("never reuses the parent or verification checkout as a shared worker workspace", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const frozen = yield* f.workspaces.freeze(threadId, f.repo);
    const context: TeamContext = { ...frozen, workers: {}, conflict: null };
    const base = context.checkouts[0]!.baseHeadSha;
    const integration = yield* f.workspaces.prepare("team-a", context);
    if (!integration) throw new Error("Missing integration worktree");
    const worker = workerFor(integration.worktreePath, base);
    const fallback = f.workspaces.workerPath("team-a", "other", 1);
    const withWorker = { ...context, workers: { [worker.threadId]: worker } };
    expect(
      yield* f.workspaces.sharedPath(withWorker, [base], fallback).pipe(Effect.provide(f.services)),
    ).toBe(fallback);

    git(f.repo, "checkout", "-q", "--detach", base);
    const detached = yield* f.workspaces.freeze(threadId, f.repo);
    const parentWorker = workerFor(f.repo, base);
    const parentContext: TeamContext = {
      ...detached,
      workers: { [parentWorker.threadId]: parentWorker },
      conflict: null,
    };
    expect(
      yield* f.workspaces
        .sharedPath(parentContext, [base], fallback)
        .pipe(Effect.provide(f.services)),
    ).toBe(fallback);
  }).pipe(Effect.provide(layerTest)),
);

it.live("rejects a symlink in the owned worktree path before creating an external checkout", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const frozen = yield* f.workspaces.freeze(threadId, f.repo);
    const context: TeamContext = { ...frozen, workers: {}, conflict: null };
    const outside = NodePath.join(f.baseDir, "outside");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "untouched");
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "team-runs"), { recursive: true });
    NodeFS.symlinkSync(outside, NodePath.join(f.stateDir, "team-runs", "worktrees"), "dir");
    expect(yield* f.workspaces.prepare("team-a", context).pipe(Effect.flip)).toMatchObject({
      code: "invalid_request",
    });
    expect(NodeFS.readdirSync(outside)).toEqual(["keep.txt"]);
    expect(NodeFS.readFileSync(NodePath.join(outside, "keep.txt"), "utf8")).toBe("untouched");
  }).pipe(Effect.provide(layerTest)),
);

it.live("rejects a traversal team ID before creating a directory outside the owned root", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const frozen = yield* f.workspaces.freeze(threadId, f.repo);
    const context: TeamContext = { ...frozen, workers: {}, conflict: null };
    const outside = NodePath.join(f.stateDir, "escaped-team");
    for (const [team, node, attempt] of [
      ["../../escaped-team", "worker", 1],
      ["team-a", "../escaped", 1],
      ["team-a", "worker", 0],
    ] as const) {
      expect(() => f.workspaces.workerPath(team, node, attempt)).toThrow(
        expect.objectContaining({ code: "invalid_request" }),
      );
    }
    yield* f.workspaces.prepare("../../escaped-team", context).pipe(Effect.flip);
    expect(NodeFS.existsSync(outside)).toBe(false);
    expect(git(f.repo, "status", "--porcelain=v1")).toBe("");
  }).pipe(Effect.provide(layerTest)),
);
