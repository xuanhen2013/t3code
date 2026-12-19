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
    busy: boolean;
    extras: Array<{ path: string; isGitRepository: boolean }>;
  } = {
    failure: null,
    busy: false,
    extras: [],
  };
  const threads = {
    getThreadRecords: () => Effect.succeed({ thread: { projectId, worktreePath: null }, runs: [] }),
    getShellSnapshot: () =>
      Effect.succeed({
        threads: state.busy
          ? [
              {
                id: threadId,
                title: "Busy",
                projectId,
                worktreePath: repo,
                activityRunStatus: "running",
              },
            ]
          : [],
        archivedThreads: [],
      }),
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

it.live("keeps sealed work and parent edits when publication is busy, dirty or out of date", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const waveId = "wave-publish";
    const attemptId = "attempt-slice";
    const worker = yield* candidates.prepareTree(checkout, waveId, attemptId, checkout.baseHeadSha);
    NodeFS.writeFileSync(NodePath.join(worker, "result.txt"), "sealed result\n");
    const sealed = yield* candidates.seal(checkout, waveId, attemptId, checkout.baseHeadSha, []);
    const candidate = sealed.candidate;
    const ref = candidate.repositories[0]!;
    expect(git(f.repo, "show", `${ref.sealedSha}:result.txt`)).toBe("sealed result");

    let intents = 0;
    const outcomes: string[] = [];
    const publish = () =>
      candidates.publish(
        checkout,
        candidate,
        Effect.sync(() => {
          intents++;
          return true;
        }),
        (status) => Effect.sync(() => void outcomes.push(status)),
        false,
      );
    f.state.busy = true;
    yield* publish();
    expect(outcomes.at(-1)).toBe("parent_busy");
    expect(intents).toBe(0);
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
    f.state.busy = false;

    NodeFS.writeFileSync(NodePath.join(f.repo, "tracked.txt"), "staged parent edit\n");
    git(f.repo, "add", "tracked.txt");
    NodeFS.writeFileSync(NodePath.join(f.repo, "tracked.txt"), "unstaged parent edit\n");
    NodeFS.writeFileSync(NodePath.join(f.repo, "untracked.txt"), "keep me\n");
    const index = git(f.repo, "write-tree");
    const status = git(f.repo, "status", "--porcelain=v1", "--untracked-files=all");
    yield* publish();
    expect(outcomes.at(-1)).toBe("patch_kept");
    expect(intents).toBe(0);
    expect(git(f.repo, "write-tree")).toBe(index);
    expect(git(f.repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(status);
    expect(NodeFS.readFileSync(NodePath.join(f.repo, "untracked.txt"), "utf8")).toBe("keep me\n");
    expect(NodeFS.existsSync(NodePath.join(f.repo, "result.txt"))).toBe(false);

    git(f.repo, "restore", "--staged", "--worktree", "tracked.txt");
    NodeFS.rmSync(NodePath.join(f.repo, "untracked.txt"));
    NodeFS.writeFileSync(NodePath.join(f.repo, "parent.txt"), "advanced parent\n");
    git(f.repo, "add", "parent.txt");
    git(f.repo, "commit", "-qm", "advance parent");
    const advanced = git(f.repo, "rev-parse", "HEAD");
    yield* publish();
    expect(outcomes.at(-1)).toBe("parent_changed");
    expect(intents).toBe(0);
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(advanced);
    expect(git(f.repo, "status", "--porcelain=v1")).toBe("");
    expect(NodeFS.existsSync(NodePath.join(f.repo, "result.txt"))).toBe(false);

    const unknown = NodePath.join(worker, "unknown.txt");
    NodeFS.writeFileSync(unknown, "written after sealing\n");
    expect(yield* candidates.dispose(checkout, waveId, worker, sealed.stamp)).toBe(false);
    expect(NodeFS.readFileSync(unknown, "utf8")).toBe("written after sealing\n");
    expect(git(f.repo, "rev-parse", ref.ref)).toBe(ref.sealedSha);
    NodeFS.rmSync(unknown);
    expect(yield* candidates.dispose(checkout, waveId, worker, sealed.stamp)).toBe(true);
  }).pipe(Effect.provide(layerTest)),
);

it.live("rejects symlinks in the candidate worktree root", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const outside = NodePath.join(f.baseDir, "outside-candidates");
    NodeFS.mkdirSync(outside);
    NodeFS.writeFileSync(NodePath.join(outside, "keep.txt"), "untouched");
    NodeFS.mkdirSync(NodePath.join(f.stateDir, "workbench"), { recursive: true });
    NodeFS.symlinkSync(outside, NodePath.join(f.stateDir, "workbench", "worktrees"), "dir");
    const error = yield* candidates
      .prepareTree(checkout, "wave-symlink", "attempt", checkout.baseHeadSha)
      .pipe(Effect.flip);
    expect(error).toMatchObject({ code: "invalid_request" });
    expect(NodeFS.readdirSync(outside)).toEqual(["keep.txt"]);
    expect(NodeFS.readFileSync(NodePath.join(outside, "keep.txt"), "utf8")).toBe("untouched");
  }).pipe(Effect.provide(layerTest)),
);

it.live("reconciles an interrupted publication without replaying an ambiguous intent", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const waveId = "wave-recover";
    const worker = yield* candidates.prepareTree(checkout, waveId, "slice", checkout.baseHeadSha);
    NodeFS.writeFileSync(NodePath.join(worker, "result.txt"), "sealed\n");
    const { candidate } = yield* candidates.seal(
      checkout,
      waveId,
      "slice",
      checkout.baseHeadSha,
      [],
    );
    const sha = candidate.repositories[0]!.sealedSha;
    let intents = 0;
    const outcomes: string[] = [];
    const recover = () =>
      candidates.publish(
        checkout,
        candidate,
        Effect.sync(() => {
          intents++;
          return true;
        }),
        (status) => Effect.sync(() => void outcomes.push(status)),
        true,
      );

    yield* recover();
    expect(outcomes.at(-1)).toBe("patch_kept");
    expect(intents).toBe(0);
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
    expect(NodeFS.existsSync(NodePath.join(f.repo, "result.txt"))).toBe(false);

    git(f.repo, "merge", "-q", "--ff-only", sha);
    yield* recover();
    expect(outcomes.at(-1)).toBe("published");
    expect(intents).toBe(0);
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(sha);
    expect(NodeFS.readFileSync(NodePath.join(f.repo, "result.txt"), "utf8")).toBe("sealed\n");
  }).pipe(Effect.provide(layerTest)),
);

it.live("composes sealed candidates, retains a conflict, and validates the human resolution", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const waveId = "wave-conflict";
    const first = yield* candidates.prepareTree(checkout, waveId, "first", checkout.baseHeadSha);
    const second = yield* candidates.prepareTree(checkout, waveId, "second", checkout.baseHeadSha);
    NodeFS.writeFileSync(NodePath.join(first, "tracked.txt"), "first version\n");
    NodeFS.writeFileSync(NodePath.join(second, "tracked.txt"), "second version\n");
    const candidateA = yield* candidates.seal(checkout, waveId, "first", checkout.baseHeadSha, []);
    const candidateB = yield* candidates.seal(checkout, waveId, "second", checkout.baseHeadSha, []);
    const ordered = [candidateA.candidate, candidateB.candidate];
    const one = yield* candidates.compose(checkout, waveId, "composition", ordered);
    if (one.kind !== "progress") throw new Error("Expected the first candidate to compose");
    const conflict = yield* candidates.compose(checkout, waveId, "composition", ordered, {
      integration: one.integration,
      index: one.index,
    });
    if (conflict.kind !== "conflict") throw new Error("Expected a retained conflict");
    expect(conflict.integration.conflictedFiles).toContain("tracked.txt");
    expect(git(conflict.integration.worktreePath, "diff", "--name-only", "--diff-filter=U")).toBe(
      "tracked.txt",
    );
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
    expect(NodeFS.readFileSync(NodePath.join(f.repo, "tracked.txt"), "utf8")).toBe("base\n");
    const cursor = { integration: conflict.integration, index: conflict.index };
    expect(
      yield* candidates.compose(checkout, waveId, "composition", ordered, cursor).pipe(Effect.flip),
    ).toMatchObject({ operation: "unresolved conflicts" });

    NodeFS.writeFileSync(
      NodePath.join(conflict.integration.worktreePath, "tracked.txt"),
      "resolved\n",
    );
    git(conflict.integration.worktreePath, "add", "tracked.txt");
    const resolved = yield* candidates.compose(checkout, waveId, "composition", ordered, cursor);
    if (resolved.kind !== "sealed") throw new Error("Expected a sealed resolution");
    const sha = resolved.candidate.repositories[0]!.sealedSha;
    expect(git(f.repo, "show", `${sha}:tracked.txt`)).toBe("resolved");
    expect(git(conflict.integration.worktreePath, "show", "-s", "--format=%P", sha)).toBe(
      `${one.integration.integratedSha} ${candidateB.candidate.repositories[0]!.sealedSha}`,
    );
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
  }).pipe(Effect.provide(layerTest)),
);

it.live("does not seal an isolated candidate that writes outside its allowed paths", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const worker = yield* candidates.prepareTree(
      checkout,
      "wave-paths",
      "restricted",
      checkout.baseHeadSha,
    );
    NodeFS.mkdirSync(NodePath.join(worker, "src"));
    NodeFS.writeFileSync(NodePath.join(worker, "src", "allowed.txt"), "allowed\n");
    NodeFS.writeFileSync(NodePath.join(worker, "outside.txt"), "out of scope\n");
    const rejected = yield* candidates
      .seal(checkout, "wave-paths", "restricted", checkout.baseHeadSha, ["src/**"])
      .pipe(Effect.flip);
    expect(rejected).toMatchObject({ operation: "allowedPaths" });
    expect(NodeFS.readFileSync(NodePath.join(worker, "outside.txt"), "utf8")).toBe(
      "out of scope\n",
    );
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
    expect(git(f.repo, "status", "--porcelain=v1")).toBe("");
  }).pipe(Effect.provide(layerTest)),
);

it.live("includes a force-added ignored file in the sealed candidate", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    NodeFS.writeFileSync(NodePath.join(f.repo, ".gitignore"), "ignored/\n");
    git(f.repo, "add", ".gitignore");
    git(f.repo, "commit", "-qm", "ignore generated files");
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const worker = yield* candidates.prepareTree(
      checkout,
      "wave-force-added",
      "slice",
      checkout.baseHeadSha,
    );
    NodeFS.mkdirSync(NodePath.join(worker, "ignored"));
    NodeFS.writeFileSync(NodePath.join(worker, "ignored", "staged.txt"), "deliberately added\n");
    NodeFS.writeFileSync(NodePath.join(worker, "ignored", "untracked.txt"), "private output\n");
    git(worker, "add", "-f", "ignored/staged.txt");
    const { candidate } = yield* candidates.seal(
      checkout,
      "wave-force-added",
      "slice",
      checkout.baseHeadSha,
      [],
    );
    const sha = candidate.repositories[0]!.sealedSha;
    expect(git(f.repo, "show", `${sha}:ignored/staged.txt`)).toBe("deliberately added");
    expect(
      NodeChildProcess.spawnSync("git", ["cat-file", "-e", `${sha}:ignored/untracked.txt`], {
        cwd: f.repo,
        stdio: "ignore",
      }).status,
    ).not.toBe(0);
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
  }).pipe(Effect.provide(layerTest)),
);

it.live("retains an untracked ignored file when disposing a sealed worktree", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    NodeFS.writeFileSync(NodePath.join(f.repo, ".gitignore"), "ignored/\n");
    git(f.repo, "add", ".gitignore");
    git(f.repo, "commit", "-qm", "ignore generated files");
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const waveId = "wave-ignored-cleanup";
    const worker = yield* candidates.prepareTree(checkout, waveId, "slice", checkout.baseHeadSha);
    NodeFS.writeFileSync(NodePath.join(worker, "tracked.txt"), "candidate\n");
    NodeFS.mkdirSync(NodePath.join(worker, "ignored"));
    const unknown = NodePath.join(worker, "ignored", "untracked.txt");
    NodeFS.writeFileSync(unknown, "private output\n");
    const sealed = yield* candidates.seal(checkout, waveId, "slice", checkout.baseHeadSha, []);
    expect(yield* candidates.dispose(checkout, waveId, worker, sealed.stamp)).toBe(false);
    expect(NodeFS.readFileSync(unknown, "utf8")).toBe("private output\n");
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(checkout.baseHeadSha);
  }).pipe(Effect.provide(layerTest)),
);

it.live("omits recompose checkout when parent HEAD resets or rewrites non-fast-forward", () =>
  Effect.gen(function* () {
    const f = yield* fixture;
    const priorHead = git(f.repo, "rev-parse", "HEAD");
    NodeFS.writeFileSync(NodePath.join(f.repo, "reverted.txt"), "will revert\n");
    git(f.repo, "add", "reverted.txt");
    git(f.repo, "commit", "-qm", "commit to revert");
    const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
    const checkout = yield* candidates.freeze(f.repo);
    const worker = yield* candidates.prepareTree(
      checkout,
      "wave-rollback",
      "slice",
      checkout.baseHeadSha,
    );
    NodeFS.writeFileSync(NodePath.join(worker, "ui.txt"), "ui change\n");
    const { candidate } = yield* candidates.seal(
      checkout,
      "wave-rollback",
      "slice",
      checkout.baseHeadSha,
      [],
    );

    // Forward advance passes actual checkout so Build can recompose onto new parent commit.
    NodeFS.writeFileSync(NodePath.join(f.repo, "forward.txt"), "forward\n");
    git(f.repo, "add", "forward.txt");
    git(f.repo, "commit", "-qm", "forward commit");
    const forwardActual: Array<typeof checkout | undefined> = [];
    yield* candidates.publish(
      checkout,
      candidate,
      Effect.succeed(true),
      (_status, actual) => Effect.sync(() => void forwardActual.push(actual)),
      false,
    );
    expect(forwardActual.at(-1)?.baseHeadSha).toBe(git(f.repo, "rev-parse", "HEAD"));

    // Non-fast-forward rollback to priorHead must NOT pass actual checkout for auto-recompose.
    git(f.repo, "reset", "--hard", priorHead);
    const rollbackEvents: Array<{ status: string; actual?: typeof checkout }> = [];
    yield* candidates.publish(
      checkout,
      candidate,
      Effect.succeed(true),
      (status, actual) =>
        Effect.sync(() => void rollbackEvents.push({ status, ...(actual ? { actual } : {}) })),
      false,
    );
    expect(rollbackEvents.at(-1)).toEqual({ status: "parent_changed" });
    expect(git(f.repo, "rev-parse", "HEAD")).toBe(priorHead);
    expect(NodeFS.existsSync(NodePath.join(f.repo, "reverted.txt"))).toBe(false);
  }).pipe(Effect.provide(layerTest)),
);

it.live(
  "records dependent slice baseSha so sealed candidate diff excludes upstream slice edits",
  () =>
    Effect.gen(function* () {
      const f = yield* fixture;
      const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.provide(f.services));
      const checkout = yield* candidates.freeze(f.repo);
      const workerA = yield* candidates.prepareTree(
        checkout,
        "wave-dep",
        "slice-a",
        checkout.baseHeadSha,
      );
      NodeFS.writeFileSync(NodePath.join(workerA, "upstream.txt"), "from slice a\n");
      const sealedA = yield* candidates.seal(
        checkout,
        "wave-dep",
        "slice-a",
        checkout.baseHeadSha,
        [],
      );
      const shaA = sealedA.candidate.repositories[0]!.sealedSha;
      const workerB = yield* candidates.prepareTree(checkout, "wave-dep", "slice-b", shaA);
      NodeFS.writeFileSync(NodePath.join(workerB, "downstream.txt"), "from slice b\n");
      const sealedB = yield* candidates.seal(checkout, "wave-dep", "slice-b", shaA, []);
      expect(sealedB.candidate.repositories[0]!.baseSha).toBe(shaA);
      expect(sealedB.candidate.diffStats).toEqual({ filesChanged: 1, additions: 1, deletions: 0 });
      expect(sealedB.body).toContain("downstream.txt");
      expect(sealedB.body).not.toContain("upstream.txt");
    }).pipe(Effect.provide(layerTest)),
);
