// oxlint-disable effecttsgo/node-builtin-import -- These fixtures exercise real Git checkouts and a private workbench database.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeThread } from "./PersistenceFixtures.ts";
import * as ServerConfig from "../src/config.ts";
import * as ServerEnvironment from "../src/environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../src/git/GitWorkflowService.ts";
import * as EventSink from "../src/orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../src/orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../src/orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../src/orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../src/project/ProjectService.ts";
import * as WorktreeSetupTracker from "../src/project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../src/provider/ProviderRegistry.ts";
import * as ServerSettings from "../src/serverSettings.ts";
import * as TeamArtifacts from "../src/team/TeamArtifacts.ts";
import * as VcsStatusBroadcaster from "../src/vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../src/workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../src/workspace/WorkspaceFolders.ts";
import * as WorkbenchService from "../src/workbench/WorkbenchService.ts";
import * as WorkbenchStore from "../src/workbench/WorkbenchStore.ts";

export const threadId = ThreadId.make("thread:workbench-build");
const projectId = ProjectId.make("project:workbench-build");
export const execute = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };
export const challenge = { instanceId: ProviderInstanceId.make("claude"), model: "claude-test" };
const decodeProvider = Schema.decodeSync(ServerProvider);
const provider = (
  selection: typeof execute,
  driver: "codex" | "claudeAgent",
  models: readonly string[] = [selection.model],
) =>
  decodeProvider({
    instanceId: selection.instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-11-01T00:00:00.000Z",
    supportedRuntimeModes: ["approval-required", "auto-accept-edits"],
    models: models.map((model) => ({
      slug: model,
      name: model,
      isCustom: false,
      capabilities: null,
    })),
    slashCommands: [],
    skills: [],
  });
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-build-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
export const git = (cwd: string, ...args: readonly string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();
export type WorkerResult = { status: "completed" | "failed"; output?: { value: unknown } };
export type Launch = { threadId: ThreadId; input: ThreadLaunch.ThreadLaunchInput };
export interface BuildFixture {
  repo: string;
  baseDir: string;
  baseSha: string;
  service: WorkbenchService.WorkbenchService["Service"];
  launched: Queue.Queue<Launch>;
  pending: Map<ThreadId, Deferred.Deferred<WorkerResult>>;
  state: { busy: boolean };
  restart: Effect.Effect<void>;
  markDeleted: (notify: boolean) => Effect.Effect<void>;
}

export const withFixture = <A, E, R>(
  run: (fixture: BuildFixture) => Effect.Effect<A, E, R>,
  options?: { git?: boolean; extraCodexModels?: readonly string[]; deletionEvents?: boolean },
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const repo = NodePath.join(config.baseDir, "repo");
    NodeFS.mkdirSync(repo);
    let baseSha = "";
    if (options?.git !== false) {
      git(repo, "init", "-q", "-b", "main");
      git(repo, "config", "user.name", "Workbench Test");
      git(repo, "config", "user.email", "workbench@example.test");
      NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "base\n");
      git(repo, "add", ".");
      git(repo, "commit", "-qm", "base");
      baseSha = git(repo, "rev-parse", "HEAD");
    }
    const launched = yield* Queue.unbounded<Launch>();
    const deletions = yield* Queue.unbounded<ThreadId>();
    const pending = new Map<ThreadId, Deferred.Deferred<WorkerResult>>();
    const summaries = new Map<ThreadId, string>();
    const state = { busy: false, deleted: false };
    const parent = makeThread(threadId, DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"), {
      projectId,
      modelSelection: execute,
      providerInstanceId: execute.instanceId,
      worktreePath: repo,
    });
    const threads = {
      getThreadRecords: (id: ThreadId) =>
        Effect.succeed({
          thread: state.deleted ? { ...parent, deletedAt: parent.createdAt } : parent,
          runs: [],
          messages: summaries.has(id)
            ? [{ role: "assistant", runId: RunId.make(`run:${id}`), text: summaries.get(id)! }]
            : [],
        }),
      getThreadShell: () => Effect.succeed(null),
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
      waitForThread: (input: { threadId: ThreadId }) => {
        const result = pending.get(input.threadId);
        if (!result) return Effect.die("No pending fake worker");
        return Deferred.await(result).pipe(Effect.map((run) => ({ timedOut: false, run })));
      },
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const launches = {
      launch: (input: ThreadLaunch.ThreadLaunchInput) =>
        Effect.gen(function* () {
          const child = input.threadId;
          const messageId = input.initialMessage?.messageId;
          if (!child || !messageId) throw new Error("Worker launch omitted its identity");
          const result = yield* Deferred.make<WorkerResult>();
          pending.set(child, result);
          summaries.set(child, `Result for ${input.modelSelection?.model}`);
          yield* Queue.offer(launched, { threadId: child, input });
          return {
            threadId: child,
            projection: { runs: [{ id: RunId.make(`run:${child}`), userMessageId: messageId }] },
            resumed: false,
          };
        }),
    } as unknown as ThreadLaunch.ThreadLaunchService["Service"];
    const support = Layer.mergeAll(
      Layer.succeed(ThreadManagement.ThreadManagementService, threads),
      Layer.succeed(ThreadLaunch.ThreadLaunchService, launches),
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:workbench-build")),
        getDescriptor: Effect.die("unused"),
      }),
      Layer.succeed(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
      } as unknown as ServerSettings.ServerSettingsService["Service"]),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([
          provider(execute, "codex", [execute.model, ...(options?.extraCodexModels ?? [])]),
          provider(challenge, "claudeAgent"),
        ]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        list: () => Effect.succeed([execute.instanceId, challenge.instanceId]),
      } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
      Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome({ id: projectId, workspaceRoot: repo }),
        snapshot: Effect.succeed({ projects: [{ id: projectId, workspaceRoot: repo }] }),
      } as unknown as ProjectService.ProjectService["Service"]),
      Layer.succeed(WorktreeSetupTracker.WorktreeSetupTracker, {
        awaitWorkspaceRelease: () => Effect.void,
        workspaceFailure: () => Effect.succeed(null),
      } as unknown as WorktreeSetupTracker.WorktreeSetupTracker["Service"]),
      Layer.succeed(WorkspaceFolders.WorkspaceFolders, {
        forThread: () => Effect.succeed({ folders: [] }),
      } as unknown as WorkspaceFolders.WorkspaceFolders["Service"]),
      Layer.succeed(GitWorkflowService.GitWorkflowService, {
        repositoryRoot: (cwd: string) =>
          Effect.sync(() => git(cwd, "rev-parse", "--show-toplevel")),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Layer.succeed(TaskFolders.TaskFolders, {
        find: () => Effect.succeed(null),
      } as unknown as TaskFolders.TaskFolders["Service"]),
      Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
        refreshStatus: () => Effect.void,
      } as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]),
      options?.deletionEvents
        ? Layer.succeed(EventSink.EventSinkV2, {
            latestSequence: () => Effect.succeed(0),
            stream: () =>
              Stream.fromQueue(deletions).pipe(
                Stream.map((deletedThreadId) => ({ event: { threadId: deletedThreadId } })),
              ),
          } as unknown as EventSink.EventSinkV2["Service"])
        : Layer.empty,
      TeamArtifacts.layer,
    );
    let scope = yield* Scope.make();
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void));
    const open = (target: Scope.Scope) =>
      Effect.gen(function* () {
        const storeContext = yield* Layer.buildWithScope(WorkbenchStore.layer, target);
        const store = Context.get(storeContext, WorkbenchStore.WorkbenchStore);
        const dependencies = Layer.merge(
          support,
          Layer.succeed(WorkbenchStore.WorkbenchStore, store),
        );
        const serviceContext = yield* Layer.buildWithScope(
          WorkbenchService.layer.pipe(Layer.provide(dependencies)),
          target,
        );
        return Context.get(serviceContext, WorkbenchService.WorkbenchService);
      });
    let current = yield* open(scope);
    const runtimeContext = yield* Effect.context<Effect.Services<ReturnType<typeof open>>>();
    const restart = Effect.gen(function* () {
      yield* Scope.close(scope, Exit.void);
      scope = yield* Scope.make();
      current = yield* open(scope);
      yield* current.recover;
    }).pipe(Effect.provide(runtimeContext), Effect.orDie);
    return yield* run({
      repo,
      baseDir: config.baseDir,
      baseSha,
      get service() {
        return current;
      },
      launched,
      pending,
      state,
      restart,
      markDeleted: (notify) =>
        Effect.sync(() => {
          state.deleted = true;
        }).pipe(
          Effect.andThen(
            notify ? Queue.offer(deletions, threadId).pipe(Effect.asVoid) : Effect.void,
          ),
        ),
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest));
