// oxlint-disable effecttsgo/node-builtin-import -- These fixtures exercise real Git checkouts and a private workbench database.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ThreadId,
  type PendingAction,
  type WorkbenchGetResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamArtifacts from "../team/TeamArtifacts.ts";
import { gateDigest } from "../team/TeamGateRunner.ts";
import { contentStamp } from "../team/TeamWorkspaceCleanup.ts";
import { verificationRequest } from "../team/TeamWorkspaces.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as WorkbenchService from "./WorkbenchService.ts";
import * as WorkbenchStore from "./WorkbenchStore.ts";

const threadId = ThreadId.make("thread:workbench-build");
const projectId = ProjectId.make("project:workbench-build");
const execute = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6" };
const challenge = { instanceId: ProviderInstanceId.make("claude"), model: "claude-test" };
const decodeProvider = Schema.decodeSync(ServerProvider);
const provider = (selection: typeof execute, driver: "codex" | "claudeAgent") =>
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
    models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
  });
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-build-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const git = (cwd: string, ...args: readonly string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();
const prependPath = (directory: string) => {
  const previousPath = process.env.PATH;
  process.env.PATH = `${directory}${NodePath.delimiter}${previousPath ?? ""}`;
  return () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  };
};

type WorkerResult = { status: "completed" | "failed"; output?: { value: unknown } };
type Launch = { threadId: ThreadId; input: ThreadLaunch.ThreadLaunchInput };
interface BuildFixture {
  repo: string;
  baseDir: string;
  baseSha: string;
  service: WorkbenchService.WorkbenchService["Service"];
  launched: Queue.Queue<Launch>;
  pending: Map<ThreadId, Deferred.Deferred<WorkerResult>>;
  state: { busy: boolean };
  restart: Effect.Effect<void>;
}

const withFixture = <A, E, R>(
  run: (fixture: BuildFixture) => Effect.Effect<A, E, R>,
  options?: { git?: boolean },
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
    const pending = new Map<ThreadId, Deferred.Deferred<WorkerResult>>();
    const state = { busy: false };
    const parent = makeThread(threadId, DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"), {
      projectId,
      modelSelection: execute,
      providerInstanceId: execute.instanceId,
      worktreePath: repo,
    });
    const threads = {
      getThreadRecords: () => Effect.succeed({ thread: parent, runs: [] }),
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
          provider(execute, "codex"),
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
    });
  }).pipe(Effect.scoped, Effect.provide(layerTest));

it.live("fingerprints normal and linked worktrees without writing objects or the index", () =>
  withFixture(({ repo, baseDir }) =>
    Effect.gen(function* () {
      const linked = NodePath.join(baseDir, "linked-worktree");
      git(repo, "worktree", "add", "--detach", "-q", linked, "HEAD");
      for (const [index, cwd] of [repo, linked].entries()) {
        NodeFS.writeFileSync(NodePath.join(cwd, ".gitignore"), "gate-output.txt\n");
        NodeFS.writeFileSync(NodePath.join(cwd, "shared.txt"), `staged ${index}\n`);
        git(cwd, "add", "shared.txt");
        NodeFS.writeFileSync(NodePath.join(cwd, "shared.txt"), `unstaged ${index}\n`);
        NodeFS.writeFileSync(NodePath.join(cwd, "untracked.txt"), `untracked ${index}\n`);
        NodeFS.writeFileSync(NodePath.join(cwd, "gate-output.txt"), `ignored ${index}\n`);
        const status = git(cwd, "status", "--porcelain=v1");
        const indexPath = git(cwd, "rev-parse", "--path-format=absolute", "--git-path", "index");
        const beforeIndex = NodeFS.readFileSync(indexPath);
        const beforeObjects = git(repo, "count-objects", "-v");

        const ordinary = yield* contentStamp(cwd);
        const managed = yield* contentStamp(cwd, true);
        expect(ordinary.all).toBe("unsealed");
        expect(managed.tree).toBe(ordinary.tree);
        expect(managed.all).not.toBe(managed.tree);
        expect(git(repo, "count-objects", "-v")).toBe(beforeObjects);
        expect(NodeFS.readFileSync(indexPath)).toEqual(beforeIndex);
        expect(git(cwd, "status", "--porcelain=v1")).toBe(status);
      }
    }),
  ),
);

const waitFor = (
  service: WorkbenchService.WorkbenchService["Service"],
  predicate: (view: WorkbenchGetResult) => boolean,
  waveId?: string,
  allowCancelled = false,
) =>
  service.subscribe({ threadId }).pipe(
    Stream.mapEffect(() => service.get({ threadId })),
    Stream.tap((view) => {
      const terminal = view.waves.find(
        (wave) =>
          (!waveId || wave.id === waveId) &&
          (wave.status === "failed" || (!allowCancelled && wave.status === "cancelled")),
      );
      if (!terminal || predicate(view)) return Effect.void;
      const errors = view.attempts.flatMap((attempt) => (attempt.error ? [attempt.error] : []));
      return Effect.die(
        new Error(`Build ${terminal.status}: ${terminal.build?.error ?? errors.join("; ")}`),
      );
    }),
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const takeWorker = (
  service: WorkbenchService.WorkbenchService["Service"],
  launched: Queue.Queue<Launch>,
  waveId: string,
) =>
  Effect.raceFirst(
    Queue.take(launched),
    waitFor(
      service,
      (view) =>
        view.waves.some(
          (wave) =>
            wave.id === waveId &&
            (["failed", "cancelled", "succeeded"].includes(wave.status) ||
              (wave.status === "waiting" &&
                !view.attempts.some(
                  (attempt) =>
                    attempt.waveId === waveId &&
                    ["queued", "running", "waiting"].includes(attempt.status),
                ))),
        ) ||
        view.attempts.some(
          (attempt) =>
            attempt.waveId === waveId &&
            attempt.stage === "slice" &&
            attempt.status === "failed" &&
            !view.attempts.some(
              (newer) =>
                newer.waveId === waveId &&
                newer.stage === "slice" &&
                newer.slotId === attempt.slotId &&
                newer.generation > attempt.generation,
            ),
        ),
      waveId,
    ).pipe(
      Effect.flatMap((view) => {
        const wave = view.waves.find((item) => item.id === waveId)!;
        const errors = view.attempts.flatMap((attempt) => (attempt.error ? [attempt.error] : []));
        return Effect.die(
          new Error(
            `Build ${wave.status} (${wave.waitReasons.join(", ")}): ${wave.build?.error ?? errors.join("; ")}`,
          ),
        );
      }),
    ),
  );

const findAction = (view: WorkbenchGetResult, waveId: string, kind: PendingAction["kind"]) =>
  view.actions.find((action) => action.waveId === waveId && action.kind === kind);

const checkoutFor = (launch: Launch) => {
  const strategy = launch.input.workspaceStrategy;
  if (strategy?.type !== "existing_worktree") throw new Error("Worker has no isolated checkout");
  return strategy.worktreePath;
};

const finishWorker = (
  pending: Map<ThreadId, Deferred.Deferred<WorkerResult>>,
  worker: Launch,
  value?: unknown,
) => {
  const result = pending.get(worker.threadId);
  if (!result) throw new Error("Missing worker result");
  return Deferred.succeed(result, {
    status: "completed",
    ...(value === undefined ? {} : { output: { value } }),
  });
};

const readySingleForPublication = (
  fixture: BuildFixture,
  id: string,
  gateCommand = { executable: process.execPath, args: ["-e", "process.exit(0)"] },
) =>
  Effect.gen(function* () {
    const { service, launched, pending } = fixture;
    const started = yield* service.startWave({
      threadId,
      requestId: `${id}-start`,
      kind: "build",
      intent: "Implement a change",
      overrides: {
        slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
        challenge,
        gate: gateCommand,
      },
    });
    const waveId = started.wave?.id;
    if (!waveId) throw new Error("Build did not return a wave");
    const worker = yield* takeWorker(service, launched, waveId);
    const workerCwd = checkoutFor(worker);
    NodeFS.writeFileSync(NodePath.join(workerCwd, "result.txt"), "integrated\n");
    yield* finishWorker(pending, worker);
    const gateView = yield* waitFor(
      service,
      (view) => !!findAction(view, waveId, "execute_gate"),
      waveId,
    );
    const gate = findAction(gateView, waveId, "execute_gate")!;
    yield* service.resolveAction({
      ...gate,
      threadId,
      requestId: `${id}-gate`,
      decision: "accept",
    });
    const audit = yield* takeWorker(service, launched, waveId);
    yield* finishWorker(pending, audit, { findings: [] });
    const ready = yield* waitFor(
      service,
      (view) => !!findAction(view, waveId, "publish_checkout"),
      waveId,
    );
    return {
      waveId,
      action: findAction(ready, waveId, "publish_checkout")!,
      ready,
      workerCwd,
      gate,
      gateView,
    };
  });

it.live("reopens its private database when the workbench coordinator restarts", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      yield* fixture.service.patchSpec({
        threadId,
        requestId: "persist-goal",
        patch: {
          blockId: "goal",
          expectedBlockVersion: 0,
          value: { kind: "goal", content: "Keep this goal" },
        },
      });
      yield* fixture.restart;
      const reopened = yield* fixture.service.get({ threadId });
      expect(reopened.spec?.blocks).toEqual([
        expect.objectContaining({ blockId: "goal", kind: "goal", content: "Keep this goal" }),
      ]);
      expect(fixture.pending.size).toBe(0);
    }),
  ),
);

it.live("does not replay an interrupted gate after reopening the private database", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const marker = NodePath.join(fixture.baseDir, "gate-ran");
      const seen = yield* Deferred.make<void>();
      const watcher = NodeFS.watch(fixture.baseDir, (_event, name) => {
        if (name?.toString() === "gate-ran") Deferred.doneUnsafe(seen, Effect.void);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));
      const service = fixture.service;
      const started = yield* service.startWave({
        threadId,
        requestId: "restart-gate-build",
        kind: "build",
        intent: "Implement and verify",
        overrides: {
          slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
          challenge,
          gate: {
            executable: process.execPath,
            args: [
              "-e",
              `const fs = require("node:fs"); fs.watch(${JSON.stringify(fixture.baseDir)}, () => {}); fs.appendFileSync(${JSON.stringify(marker)}, "ran\\n");`,
            ],
          },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const worker = yield* takeWorker(service, fixture.launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), "result.txt"), "built\n");
      yield* finishWorker(fixture.pending, worker);
      const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
      const action = findAction(ready, waveId, "execute_gate")!;
      yield* service.resolveAction({
        ...action,
        threadId,
        requestId: "restart-gate-approve",
        decision: "accept",
      });
      yield* Deferred.await(seen);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("ran\n");
      yield* fixture.restart;
      const recovered = yield* waitFor(fixture.service, (view) =>
        view.waves.some((wave) => wave.id === waveId && wave.build?.gate.status === "unknown"),
      );
      expect(recovered.waves.find((wave) => wave.id === waveId)?.build?.gate.status).toBe(
        "unknown",
      );
      const replay = yield* fixture.service
        .resolveAction({
          ...action,
          threadId,
          requestId: "restart-gate-replay",
          decision: "accept",
        })
        .pipe(Effect.result);
      expect(Result.isFailure(replay)).toBe(true);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("ran\n");
      expect(findAction(recovered, waveId, "publish_checkout")).toBeUndefined();
      expect(yield* Queue.size(fixture.launched)).toBe(0);
    }),
  ),
);

it.live("cancels a running gate after its first log and retains its unknown files", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const { baseDir, service, launched, pending } = fixture;
      const exitedPath = NodePath.join(baseDir, "gate-exited");
      const releasePath = NodePath.join(baseDir, "release-gate");
      const latePath = NodePath.join(baseDir, "gate-wrote-late");
      const gateEnded = yield* Deferred.make<void>();
      const watcher = NodeFS.watch(baseDir, () => {
        if (NodeFS.existsSync(exitedPath) || NodeFS.existsSync(latePath))
          Deferred.doneUnsafe(gateEnded, Effect.void);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));
      const started = yield* service.startWave({
        threadId,
        requestId: "cancel-gate-build",
        kind: "build",
        intent: "Implement and verify",
        overrides: {
          slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
          challenge,
          gate: {
            executable: process.execPath,
            args: [
              "-e",
              [
                'const fs = require("node:fs");',
                `process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(exitedPath)}, "terminated\\n"); process.exit(0); });`,
                `fs.watch(${JSON.stringify(baseDir)}, (_event, name) => { if (name === "release-gate") { fs.writeFileSync(${JSON.stringify(latePath)}, "late\\n"); process.exit(0); } });`,
                'fs.writeFileSync("unknown-gate.txt", "preserve\\n");',
                'process.stdout.write("G");',
              ].join("\n"),
            ],
          },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const worker = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), "result.txt"), "built\n");
      yield* finishWorker(pending, worker);
      const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
      const action = findAction(ready, waveId, "execute_gate")!;
      yield* service.resolveAction({
        ...action,
        threadId,
        requestId: "cancel-gate-approve",
        decision: "accept",
      });
      const running = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) =>
            wave.id === waveId &&
            !!wave.build?.gate.artifactId &&
            (wave.build.gate.outputBytes ?? 0) > 0,
        ),
      );
      const gate = running.waves.find((wave) => wave.id === waveId)!.build!.gate;
      expect(
        yield* service.readArtifact({ threadId, artifactId: gate.artifactId!, kind: "gate_log" }),
      ).toMatchObject({ text: "G" });
      const current = yield* service.get({ threadId });
      yield* service.control({
        threadId,
        requestId: "cancel-gate",
        waveId,
        expectedRevision: current.waves.find((wave) => wave.id === waveId)!.revision,
        command: "cancel",
      });
      const cancelled = yield* waitFor(
        service,
        (view) =>
          view.waves.some(
            (wave) =>
              wave.id === waveId &&
              wave.status === "cancelled" &&
              wave.build?.cleanupPending !== undefined,
          ),
        waveId,
        true,
      );
      NodeFS.writeFileSync(releasePath, "continue\n");
      yield* Deferred.await(gateEnded);
      expect(NodeFS.existsSync(latePath)).toBe(false);
      expect(NodeFS.readFileSync(exitedPath, "utf8")).toBe("terminated\n");
      expect(cancelled.actions.filter((item) => item.waveId === waveId)).toEqual([]);
      expect(cancelled.waves.find((wave) => wave.id === waveId)?.build?.cleanupPending).toContain(
        gate.cwd,
      );
      expect(NodeFS.readFileSync(NodePath.join(gate.cwd!, "unknown-gate.txt"), "utf8")).toBe(
        "preserve\n",
      );
      expect(git(fixture.repo, "rev-parse", "HEAD")).toBe(fixture.baseSha);
    }),
  ),
);

it.live("keeps a candidate when publication was interrupted after recording its intent", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const { repo, baseDir, baseSha } = fixture;
      const ready = yield* readySingleForPublication(fixture, "restart-publish");
      const marker = NodePath.join(baseDir, "publish-started");
      const binDir = NodePath.join(baseDir, "bin");
      NodeFS.mkdirSync(binDir);
      const realGit = NodeChildProcess.execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      const wrapper = NodePath.join(binDir, "git");
      NodeFS.writeFileSync(
        wrapper,
        [
          `#!${process.execPath}`,
          `const fs = require("node:fs");`,
          `const args = process.argv.slice(2);`,
          `if (args.includes("merge") && args.includes("--ff-only")) {`,
          `  fs.watch(${JSON.stringify(baseDir)}, () => {});`,
          `  fs.appendFileSync(${JSON.stringify(marker)}, "started\\n");`,
          `} else {`,
          `  const child = require("node:child_process").spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });`,
          `  process.exit(child.status === null ? 1 : child.status);`,
          `}`,
        ].join("\n"),
        { mode: 0o755 },
      );
      const seen = yield* Deferred.make<void>();
      const watcher = NodeFS.watch(baseDir, (_event, name) => {
        if (name?.toString() === "publish-started") Deferred.doneUnsafe(seen, Effect.void);
      });
      yield* Effect.addFinalizer(() => Effect.sync(() => watcher.close()));
      const restorePath = yield* Effect.sync(() => prependPath(binDir));
      yield* Effect.addFinalizer(() => Effect.sync(restorePath));
      yield* fixture.service.resolveAction({
        ...ready.action,
        threadId,
        requestId: "restart-publish-approve",
        decision: "accept",
      });
      yield* Deferred.await(seen);
      restorePath();
      yield* fixture.restart;
      const recovered = yield* waitFor(fixture.service, (view) =>
        view.waves.some((wave) => wave.id === ready.waveId && wave.publishOutcome === "patch_kept"),
      );
      const wave = recovered.waves.find((item) => item.id === ready.waveId)!;
      expect(wave.build?.candidateId).toBeDefined();
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      expect(NodeFS.existsSync(NodePath.join(repo, "result.txt"))).toBe(false);
      expect(NodeFS.readFileSync(marker, "utf8")).toBe("started\n");
      const replay = yield* fixture.service
        .resolveAction({
          ...ready.action,
          threadId,
          requestId: "restart-publish-replay",
          decision: "accept",
        })
        .pipe(Effect.result);
      expect(Result.isFailure(replay)).toBe(true);
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live("rejects a Build in a non-Git workspace without launching a worker", () =>
  withFixture(
    ({ service, pending }) =>
      Effect.gen(function* () {
        const error = yield* service
          .startWave({
            threadId,
            requestId: "non-git",
            kind: "build",
            intent: "Implement the slice",
            overrides: {
              slices: [
                { id: "one", title: "One", task: "Implement", dependsOn: [], model: execute },
              ],
              challenge,
              gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
            },
          })
          .pipe(Effect.flip);
        expect(error.code).toBe("invalid_request");
        expect(error.message).toMatch(/git/i);
        expect(pending.size).toBe(0);
        expect((yield* service.get({ threadId })).waves).toHaveLength(0);
      }),
    { git: false },
  ),
);

it.live("requires a person to approve a Build requested by an agent before launching", () =>
  withFixture(({ repo, service, launched, pending }) =>
    Effect.gen(function* () {
      const started = yield* service.startWave(
        {
          threadId,
          requestId: "agent-build",
          kind: "build",
          intent: "Implement a change",
          overrides: {
            slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
            challenge,
            gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
          },
        },
        false,
      );
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const ready = yield* service.get({ threadId });
      const action = findAction(ready, waveId, "request_capability");
      if (!action) throw new Error("Missing capability approval");
      expect(pending.size).toBe(0);
      expect(yield* Queue.size(launched)).toBe(0);
      const rejected = yield* service
        .resolveAction({
          ...action,
          digest: "0".repeat(64),
          threadId,
          requestId: "agent-build-forged",
          decision: "accept",
        })
        .pipe(Effect.flip);
      expect(rejected.code).toBe("forbidden");
      expect(pending.size).toBe(0);
      yield* service.resolveAction({
        ...action,
        threadId,
        requestId: "agent-build-approve",
        decision: "accept",
      });
      const worker = yield* takeWorker(service, launched, waveId);
      expect(checkoutFor(worker)).not.toBe(repo);
    }),
  ),
);

it.live("stops an out-of-scope slice before creating a gate approval", () =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      const started = yield* service.startWave({
        threadId,
        requestId: "paths-build",
        kind: "build",
        intent: "Change only src",
        overrides: {
          slices: [
            {
              id: "one",
              title: "One",
              task: "Implement",
              dependsOn: [],
              allowedPaths: ["src/**"],
              model: execute,
            },
          ],
          challenge,
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const worker = yield* takeWorker(service, launched, waveId);
      const cwd = checkoutFor(worker);
      NodeFS.mkdirSync(NodePath.join(cwd, "src"));
      NodeFS.writeFileSync(NodePath.join(cwd, "src", "allowed.txt"), "allowed\n");
      NodeFS.writeFileSync(NodePath.join(cwd, "outside.txt"), "not allowed\n");
      yield* finishWorker(pending, worker);
      const blocked = yield* waitFor(service, (view) =>
        view.waves.some((wave) => wave.id === waveId && wave.waitReasons.includes("worker_input")),
      );
      expect(
        blocked.attempts.find((attempt) => attempt.childThreadId === worker.threadId),
      ).toMatchObject({
        status: "failed",
        error: expect.stringContaining("outside allowed paths"),
      });
      expect(findAction(blocked, waveId, "execute_gate")).toBeUndefined();
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      expect(NodeFS.readFileSync(NodePath.join(cwd, "outside.txt"), "utf8")).toBe("not allowed\n");
    }),
  ),
);

it.live.each([1, 2] as const)(
  "composes %s isolated slice(s), gates and audits the exact candidate, then publishes it",
  (count) =>
    withFixture(({ repo, baseDir, baseSha, service, launched, pending }) =>
      Effect.gen(function* () {
        const marker = NodePath.join(baseDir, "gate-head.txt");
        const command = {
          executable: process.execPath,
          args: [
            "-e",
            `require("node:fs").writeFileSync(${JSON.stringify(marker)}, require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }));`,
          ],
        };
        const slices = Array.from({ length: count }, (_, index) => ({
          id: `slice-${index + 1}`,
          title: `Slice ${index + 1}`,
          task: `Implement slice ${index + 1}`,
          dependsOn: [],
          model: execute,
        }));
        const started = yield* service.startWave({
          threadId,
          requestId: `build-${count}`,
          kind: "build",
          intent: "Implement both independent changes",
          overrides: { slices, challenge, gate: command },
        });
        const waveId = started.wave?.id;
        if (!waveId) throw new Error("Build did not return a wave");
        const workers = yield* Effect.forEach(slices, () => takeWorker(service, launched, waveId));
        const paths = workers.map(checkoutFor);
        expect(new Set(paths).size).toBe(count);
        for (const [index, cwd] of paths.entries()) {
          expect(cwd).not.toBe(repo);
          expect(git(cwd, "rev-parse", "HEAD")).toBe(baseSha);
          NodeFS.writeFileSync(
            NodePath.join(cwd, `result-${index + 1}.txt`),
            `worker ${index + 1}\n`,
          );
        }

        if (workers.length === 2) {
          const last = workers[1]!;
          yield* finishWorker(pending, last);
          yield* waitFor(service, (view) =>
            view.attempts.some(
              (attempt) =>
                attempt.childThreadId === last.threadId && attempt.status === "succeeded",
            ),
          );
          expect(NodeFS.existsSync(marker)).toBe(false);
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
        }
        yield* finishWorker(pending, workers[0]!);

        const readyForGate = yield* waitFor(
          service,
          (view) => !!findAction(view, waveId, "execute_gate"),
        );
        const gateAction = findAction(readyForGate, waveId, "execute_gate")!;
        expect(NodeFS.existsSync(marker)).toBe(false);
        expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
        yield* service.resolveAction({
          ...gateAction,
          threadId,
          requestId: `approve-gate-${count}`,
          decision: "accept",
        });

        const audit = yield* takeWorker(service, launched, waveId);
        expect(audit.input.modelSelection).toMatchObject(challenge);
        const gated = yield* service.get({ threadId });
        const build = gated.waves.find((wave) => wave.id === waveId)?.build;
        const gatedSha = build?.gate.sha;
        expect(build?.gate.status).toBe("passed");
        expect(gatedSha).toMatch(/^[0-9a-f]{40,64}$/);
        expect(NodeFS.readFileSync(marker, "utf8").trim()).toBe(gatedSha);
        expect(git(checkoutFor(audit), "rev-parse", "HEAD")).toBe(gatedSha);
        yield* finishWorker(pending, audit, { findings: [] });

        const readyToPublish = yield* waitFor(
          service,
          (view) => !!findAction(view, waveId, "publish_checkout"),
        );
        const beforePublish = readyToPublish.waves.find((wave) => wave.id === waveId);
        expect(beforePublish?.build?.audit).toMatchObject({ sha: gatedSha, blocking: 0 });
        expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
        const publishAction = findAction(readyToPublish, waveId, "publish_checkout")!;
        yield* service.resolveAction({
          ...publishAction,
          threadId,
          requestId: `approve-publish-${count}`,
          decision: "accept",
        });
        const finished = yield* waitFor(service, (view) =>
          view.waves.some((wave) => wave.id === waveId && wave.status === "succeeded"),
        );
        expect(finished.waves.find((wave) => wave.id === waveId)?.publishOutcome).toBe("published");
        expect(git(repo, "rev-parse", "HEAD")).toBe(gatedSha);
        for (let index = 0; index < count; index++) {
          expect(NodeFS.readFileSync(NodePath.join(repo, `result-${index + 1}.txt`), "utf8")).toBe(
            `worker ${index + 1}\n`,
          );
        }
      }),
    ),
);

it.live("gives a dependent slice the combined output of every prerequisite", () =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      const started = yield* service.startWave({
        threadId,
        requestId: "dependent-build",
        kind: "build",
        intent: "Implement two prerequisites and their dependent",
        overrides: {
          slices: [
            { id: "one", title: "One", task: "First prerequisite", dependsOn: [], model: execute },
            { id: "two", title: "Two", task: "Second prerequisite", dependsOn: [], model: execute },
            {
              id: "three",
              title: "Three",
              task: "Use both",
              dependsOn: ["one", "two"],
              model: execute,
            },
          ],
          challenge,
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const first = yield* takeWorker(service, launched, waveId);
      const second = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(first), "first.txt"), "first\n");
      NodeFS.writeFileSync(NodePath.join(checkoutFor(second), "second.txt"), "second\n");
      yield* finishWorker(pending, second);
      yield* waitFor(service, (view) =>
        view.attempts.some(
          (attempt) => attempt.childThreadId === second.threadId && attempt.status === "succeeded",
        ),
      );
      expect(yield* Queue.size(launched)).toBe(0);
      yield* finishWorker(pending, first);
      const dependent = yield* takeWorker(service, launched, waveId);
      const cwd = checkoutFor(dependent);
      expect(NodeFS.existsSync(NodePath.join(cwd, "first.txt"))).toBe(true);
      expect(NodeFS.existsSync(NodePath.join(cwd, "second.txt"))).toBe(true);
      expect(NodeFS.readFileSync(NodePath.join(cwd, "first.txt"), "utf8")).toBe("first\n");
      expect(NodeFS.readFileSync(NodePath.join(cwd, "second.txt"), "utf8")).toBe("second\n");
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      NodeFS.writeFileSync(NodePath.join(cwd, "third.txt"), "dependent\n");
      yield* finishWorker(pending, dependent);
      const gateView = yield* waitFor(
        service,
        (view) => !!findAction(view, waveId, "execute_gate"),
      );
      const gate = findAction(gateView, waveId, "execute_gate")!;
      yield* service.resolveAction({
        ...gate,
        threadId,
        requestId: "dependent-gate",
        decision: "accept",
      });
      const audit = yield* takeWorker(service, launched, waveId);
      yield* finishWorker(pending, audit, { findings: [] });
      const ready = yield* waitFor(
        service,
        (view) => !!findAction(view, waveId, "publish_checkout"),
      );
      const publish = findAction(ready, waveId, "publish_checkout")!;
      yield* service.resolveAction({
        ...publish,
        threadId,
        requestId: "dependent-publish",
        decision: "accept",
      });
      yield* waitFor(service, (view) =>
        view.waves.some((wave) => wave.id === waveId && wave.status === "succeeded"),
      );
      expect(NodeFS.readFileSync(NodePath.join(repo, "first.txt"), "utf8")).toBe("first\n");
      expect(NodeFS.readFileSync(NodePath.join(repo, "second.txt"), "utf8")).toBe("second\n");
      expect(NodeFS.readFileSync(NodePath.join(repo, "third.txt"), "utf8")).toBe("dependent\n");
    }),
  ),
);

it.live("reuses a resolved prerequisite conflict when composing the dependent result", () =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      const started = yield* service.startWave({
        threadId,
        requestId: "dependent-conflict-build",
        kind: "build",
        intent: "Resolve conflicting prerequisites before the dependent",
        overrides: {
          slices: [
            { id: "one", title: "One", task: "Change shared", dependsOn: [], model: execute },
            { id: "two", title: "Two", task: "Also change shared", dependsOn: [], model: execute },
            {
              id: "three",
              title: "Three",
              task: "Use both",
              dependsOn: ["one", "two"],
              model: execute,
            },
          ],
          challenge,
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const first = yield* takeWorker(service, launched, waveId);
      const second = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(first), "shared.txt"), "first\n");
      NodeFS.writeFileSync(NodePath.join(checkoutFor(second), "shared.txt"), "second\n");
      yield* finishWorker(pending, second);
      yield* finishWorker(pending, first);
      const blocked = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) => wave.id === waveId && wave.waitReasons.includes("merge_conflict"),
        ),
      );
      const wave = blocked.waves.find((item) => item.id === waveId)!;
      const conflict = wave.build?.conflict;
      if (!conflict) throw new Error("Conflict has no worktree");
      expect(yield* Queue.size(launched)).toBe(0);
      NodeFS.writeFileSync(NodePath.join(conflict.worktreePath, "shared.txt"), "resolved\n");
      git(conflict.worktreePath, "add", "shared.txt");
      yield* service.control({
        threadId,
        requestId: "dependent-check-resolution",
        waveId,
        expectedRevision: wave.revision,
        command: "check_resolution",
      });
      const dependent = yield* takeWorker(service, launched, waveId);
      const cwd = checkoutFor(dependent);
      expect(NodeFS.readFileSync(NodePath.join(cwd, "shared.txt"), "utf8")).toBe("resolved\n");
      NodeFS.writeFileSync(NodePath.join(cwd, "dependent.txt"), "finished\n");
      const beforeFinish = (yield* service.get({ threadId })).waves.find(
        (item) => item.id === waveId,
      )!;
      yield* finishWorker(pending, dependent);
      const composed = yield* waitFor(
        service,
        (view) =>
          !!findAction(view, waveId, "execute_gate") ||
          view.waves.some(
            (item) =>
              item.id === waveId &&
              item.revision > beforeFinish.revision &&
              item.waitReasons.includes("merge_conflict"),
          ),
      );
      expect(findAction(composed, waveId, "execute_gate")).toBeDefined();
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live("reruns the gate and independent audit against the new SHA after a P1 repair", () =>
  withFixture(({ repo, baseDir, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      const marker = NodePath.join(baseDir, "gate-heads.txt");
      const started = yield* service.startWave({
        threadId,
        requestId: "build-repair",
        kind: "build",
        intent: "Produce the validated result",
        overrides: {
          slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
          challenge,
          maxAutoFixRounds: 2,
          gate: {
            executable: process.execPath,
            args: [
              "-e",
              `require("node:fs").appendFileSync(${JSON.stringify(marker)}, require("node:child_process").execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }));`,
            ],
          },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const worker = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), "result.txt"), "broken\n");
      yield* finishWorker(pending, worker);

      const gateFor = (requestId: string) =>
        Effect.gen(function* () {
          const ready = yield* waitFor(
            service,
            (view) => !!findAction(view, waveId, "execute_gate"),
          );
          const action = findAction(ready, waveId, "execute_gate")!;
          yield* service.resolveAction({ ...action, threadId, requestId, decision: "accept" });
          const audit = yield* takeWorker(service, launched, waveId);
          expect(audit.input.modelSelection).toMatchObject(challenge);
          const view = yield* service.get({ threadId });
          const build = view.waves.find((wave) => wave.id === waveId)?.build;
          expect(build?.gate.status).toBe("passed");
          if (!build?.gate.sha) throw new Error("Gate did not record its source SHA");
          expect(git(checkoutFor(audit), "rev-parse", "HEAD")).toBe(build.gate.sha);
          return { audit, sha: build.gate.sha, action };
        });
      const first = yield* gateFor("repair-gate-1");
      yield* finishWorker(pending, first.audit, {
        findings: [
          {
            severity: "p1",
            file: "result.txt",
            line: 1,
            title: "Result is invalid",
            evidence: "The result contains broken output.",
            suggestion: "Write the validated result.",
            fingerprint: "invalid-result",
          },
        ],
      });
      const repair = yield* takeWorker(service, launched, waveId);
      expect(repair.input.modelSelection).toMatchObject(execute);
      expect(git(checkoutFor(repair), "rev-parse", "HEAD")).toBe(first.sha);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(repair), "result.txt"), "fixed\n");
      yield* finishWorker(pending, repair);

      const second = yield* gateFor("repair-gate-2");
      expect(second.sha).not.toBe(first.sha);
      expect(second.action.digest).not.toBe(first.action.digest);
      expect(NodeFS.readFileSync(marker, "utf8").trim().split("\n")).toEqual([
        first.sha,
        second.sha,
      ]);
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      yield* finishWorker(pending, second.audit, { findings: [] });
      const ready = yield* waitFor(
        service,
        (view) => !!findAction(view, waveId, "publish_checkout"),
      );
      const build = ready.waves.find((wave) => wave.id === waveId)?.build;
      expect(build?.fixRound).toBe(1);
      expect(build?.audit).toMatchObject({ sha: second.sha, blocking: 0 });
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live("retains a slice conflict until a staged resolution is checked", () =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      const started = yield* service.startWave({
        threadId,
        requestId: "build-conflict",
        kind: "build",
        intent: "Compose two conflicting changes",
        overrides: {
          slices: [
            { id: "one", title: "One", task: "Change shared", dependsOn: [], model: execute },
            { id: "two", title: "Two", task: "Also change shared", dependsOn: [], model: execute },
          ],
          challenge,
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const first = yield* takeWorker(service, launched, waveId);
      const second = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(first), "shared.txt"), "first\n");
      NodeFS.writeFileSync(NodePath.join(checkoutFor(second), "shared.txt"), "second\n");
      yield* finishWorker(pending, first);
      yield* waitFor(service, (view) =>
        view.attempts.some(
          (attempt) => attempt.childThreadId === first.threadId && attempt.status === "succeeded",
        ),
      );
      yield* finishWorker(pending, second);

      const blocked = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) => wave.id === waveId && wave.waitReasons.includes("merge_conflict"),
        ),
      );
      const wave = blocked.waves.find((item) => item.id === waveId)!;
      const conflict = wave.build?.conflict;
      if (!conflict) throw new Error("Conflict has no worktree");
      expect(conflict.files).toEqual(["shared.txt"]);
      expect(git(conflict.worktreePath, "diff", "--name-only", "--diff-filter=U")).toContain(
        "shared.txt",
      );
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      expect(NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")).toBe("base\n");
      yield* service.control({
        threadId,
        requestId: "check-unresolved",
        waveId,
        expectedRevision: wave.revision,
        command: "check_resolution",
      });
      const unresolved = yield* waitFor(service, (view) =>
        view.waves.some(
          (item) =>
            item.id === waveId &&
            item.waitReasons.includes("merge_conflict") &&
            !!item.build?.error,
        ),
      );
      expect(git(conflict.worktreePath, "diff", "--name-only", "--diff-filter=U")).toContain(
        "shared.txt",
      );
      expect(findAction(unresolved, waveId, "execute_gate")).toBeUndefined();
      NodeFS.writeFileSync(NodePath.join(conflict.worktreePath, "shared.txt"), "resolved\n");
      NodeFS.writeFileSync(NodePath.join(conflict.worktreePath, "unrelated.txt"), "unrelated\n");
      git(conflict.worktreePath, "add", "shared.txt", "unrelated.txt");
      const beforeHead = git(conflict.worktreePath, "rev-parse", "HEAD");
      const beforeMergeHead = git(conflict.worktreePath, "rev-parse", "MERGE_HEAD");
      const beforeIndex = git(conflict.worktreePath, "write-tree");
      const beforeStatus = git(conflict.worktreePath, "status", "--porcelain=v1");
      const previousRevision = unresolved.waves.find((item) => item.id === waveId)!.revision;
      yield* service.control({
        threadId,
        requestId: "check-outside-resolution",
        waveId,
        expectedRevision: previousRevision,
        command: "check_resolution",
      });
      const outside = yield* waitFor(service, (view) =>
        view.waves.some(
          (item) =>
            item.id === waveId &&
            item.revision > previousRevision &&
            item.waitReasons.includes("merge_conflict") &&
            !!item.build?.error,
        ),
      );
      expect(findAction(outside, waveId, "execute_gate")).toBeUndefined();
      expect(outside.waves.find((item) => item.id === waveId)?.build?.conflict).toEqual(conflict);
      expect(git(conflict.worktreePath, "rev-parse", "HEAD")).toBe(beforeHead);
      expect(git(conflict.worktreePath, "rev-parse", "MERGE_HEAD")).toBe(beforeMergeHead);
      expect(git(conflict.worktreePath, "write-tree")).toBe(beforeIndex);
      expect(git(conflict.worktreePath, "status", "--porcelain=v1")).toBe(beforeStatus);
      expect(
        NodeFS.readFileSync(NodePath.join(conflict.worktreePath, "unrelated.txt"), "utf8"),
      ).toBe("unrelated\n");
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      git(conflict.worktreePath, "rm", "--cached", "-q", "--", "unrelated.txt");
      NodeFS.unlinkSync(NodePath.join(conflict.worktreePath, "unrelated.txt"));
      yield* service.control({
        threadId,
        requestId: "check-resolution",
        waveId,
        expectedRevision: outside.waves.find((item) => item.id === waveId)!.revision,
        command: "check_resolution",
      });
      const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
      expect(ready.waves.find((item) => item.id === waveId)?.build?.conflict).toBeUndefined();
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live("keeps the patch and all parent edits when the checkout becomes dirty before publish", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const { repo, baseSha, service } = fixture;
      const { waveId, action } = yield* readySingleForPublication(fixture, "dirty-parent");
      NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "staged parent\n");
      git(repo, "add", "shared.txt");
      NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "unstaged parent\n");
      NodeFS.writeFileSync(NodePath.join(repo, "user.txt"), "untracked parent\n");
      const beforeIndex = git(repo, "write-tree");
      const beforeStatus = git(repo, "status", "--porcelain=v1", "--untracked-files=all");
      yield* service.resolveAction({
        ...action,
        threadId,
        requestId: "dirty-parent-publish",
        decision: "accept",
      });
      const finished = yield* waitFor(service, (view) =>
        view.waves.some((wave) => wave.id === waveId && wave.publishOutcome === "patch_kept"),
      );
      expect(finished.waves.find((wave) => wave.id === waveId)?.build?.candidateId).toBeDefined();
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      expect(git(repo, "write-tree")).toBe(beforeIndex);
      expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(beforeStatus);
      expect(NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")).toBe(
        "unstaged parent\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(repo, "user.txt"), "utf8")).toBe(
        "untracked parent\n",
      );
      expect(NodeFS.existsSync(NodePath.join(repo, "result.txt"))).toBe(false);
    }),
  ),
);

it.live("waits when an ordinary thread is active in the parent checkout", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const { repo, baseSha, service, state } = fixture;
      const { waveId, action } = yield* readySingleForPublication(fixture, "busy-parent");
      state.busy = true;
      yield* service.resolveAction({
        ...action,
        threadId,
        requestId: "busy-parent-publish",
        decision: "accept",
      });
      const blocked = yield* waitFor(service, (view) =>
        view.waves.some((wave) => wave.id === waveId && wave.waitReasons.includes("parent_busy")),
      );
      expect(blocked.waves.find((wave) => wave.id === waveId)?.publishOutcome).toBe("none");
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      expect(git(repo, "status", "--porcelain=v1")).toBe("");
      expect(NodeFS.existsSync(NodePath.join(repo, "result.txt"))).toBe(false);
    }),
  ),
);

it.live("invalidates the old approval and revalidates after the parent HEAD moves", () =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const { repo, baseDir, baseSha, service, launched, pending } = fixture;
      const invocations = NodePath.join(baseDir, "gate-argv.jsonl");
      const executable = NodePath.join(baseDir, "git-gate");
      const realGit = NodeChildProcess.execFileSync("which", ["git"], { encoding: "utf8" }).trim();
      NodeFS.writeFileSync(
        executable,
        [
          `#!${process.execPath}`,
          `require("node:fs").appendFileSync(${JSON.stringify(invocations)}, JSON.stringify(process.argv.slice(2)) + "\\n");`,
          `require("node:child_process").execFileSync(${JSON.stringify(realGit)}, process.argv.slice(2), { stdio: "inherit" });`,
        ].join("\n"),
        { mode: 0o755 },
      );
      const old = yield* readySingleForPublication(fixture, "old-head", {
        executable,
        args: ["diff", "--check", "{baseSha}", "HEAD", "--"],
      });
      const oldSha = old.ready.waves.find((wave) => wave.id === old.waveId)?.build?.gate.sha;
      expect(oldSha).toBeDefined();
      const oldGate = old.gateView.waves.find((wave) => wave.id === old.waveId)!.build!.gate;
      expect(oldGate.command).toEqual({
        executable,
        args: ["diff", "--check", baseSha, "HEAD", "--"],
      });
      expect(
        NodeFS.readFileSync(invocations, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([["diff", "--check", baseSha, "HEAD", "--"]]);
      NodeFS.writeFileSync(NodePath.join(repo, "parent.txt"), "parent change\n");
      git(repo, "add", "parent.txt");
      git(repo, "commit", "-qm", "advance parent");
      const advanced = git(repo, "rev-parse", "HEAD");
      yield* service.resolveAction({
        ...old.action,
        threadId,
        requestId: "old-head-publish",
        decision: "accept",
      });
      expect(git(repo, "rev-parse", "HEAD")).toBe(advanced);
      expect(NodeFS.existsSync(NodePath.join(repo, "result.txt"))).toBe(false);
      const rerun = yield* waitFor(
        service,
        (view) => !!findAction(view, old.waveId, "execute_gate"),
        old.waveId,
      );
      const gate = findAction(rerun, old.waveId, "execute_gate")!;
      const build = rerun.waves.find((wave) => wave.id === old.waveId)!.build!;
      const newSha = build.gate.sha;
      expect(newSha).not.toBe(oldSha);
      expect(build.gate.command).toEqual({
        executable,
        args: ["diff", "--check", advanced, "HEAD", "--"],
      });
      const candidate = build.candidates.find((item) => item.id === build.candidateId)!;
      const verification = verificationRequest(candidate, build.gate.cwd!, build.gate.command);
      expect(build.gate.digest).toBe(gateDigest(verification));
      expect(build.gate.digest).not.toBe(
        gateDigest({
          ...verification,
          command: { ...verification.command, args: ["diff", "--check", baseSha, "HEAD", "--"] },
        }),
      );
      expect(build.gate.digest).not.toBe(oldGate.digest);
      expect(gate.digest).not.toBe(old.gate.digest);
      yield* service.resolveAction({
        ...gate,
        threadId,
        requestId: "new-head-gate",
        decision: "accept",
      });
      const audit = yield* takeWorker(service, launched, old.waveId);
      expect(
        NodeFS.readFileSync(invocations, "utf8")
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line)),
      ).toEqual([
        ["diff", "--check", baseSha, "HEAD", "--"],
        ["diff", "--check", advanced, "HEAD", "--"],
      ]);
      expect(audit.input.modelSelection).toMatchObject(challenge);
      expect(git(checkoutFor(audit), "rev-parse", "HEAD")).toBe(newSha);
      yield* finishWorker(pending, audit, { findings: [] });
      const fresh = yield* waitFor(
        service,
        (view) => !!findAction(view, old.waveId, "publish_checkout"),
        old.waveId,
      );
      expect(fresh.waves.find((wave) => wave.id === old.waveId)?.build?.audit).toMatchObject({
        sha: newSha,
        blocking: 0,
      });
      const publish = findAction(fresh, old.waveId, "publish_checkout")!;
      expect(publish.digest).not.toBe(old.action.digest);
      yield* service.resolveAction({
        ...publish,
        threadId,
        requestId: "new-head-publish",
        decision: "accept",
      });
      const done = yield* waitFor(
        service,
        (view) => view.waves.some((wave) => wave.id === old.waveId && wave.status === "succeeded"),
        old.waveId,
      );
      expect(done.waves.find((wave) => wave.id === old.waveId)?.publishOutcome).toBe("published");
      expect(git(repo, "rev-parse", "HEAD")).toBe(newSha);
      expect(NodeFS.readFileSync(NodePath.join(repo, "parent.txt"), "utf8")).toBe(
        "parent change\n",
      );
      expect(NodeFS.readFileSync(NodePath.join(repo, "result.txt"), "utf8")).toBe("integrated\n");
    }),
  ),
);

it.live.each([
  { filename: "unknown.txt", ignored: false },
  { filename: ".hidden-result", ignored: true },
])("leaves cleanup pending when a sealed worker gains $filename", ({ filename, ignored }) =>
  withFixture((fixture) =>
    Effect.gen(function* () {
      const { repo, service } = fixture;
      if (ignored) {
        const exclude = git(repo, "rev-parse", "--git-path", "info/exclude");
        NodeFS.appendFileSync(NodePath.resolve(repo, exclude), `${filename}\n`);
      }
      const { waveId, action, workerCwd } = yield* readySingleForPublication(fixture, "cleanup");
      const unknown = NodePath.join(workerCwd, filename);
      NodeFS.writeFileSync(unknown, "preserve after sealing\n");
      if (ignored) expect(git(workerCwd, "check-ignore", filename)).toBe(filename);
      yield* service.resolveAction({
        ...action,
        threadId,
        requestId: "cleanup-publish",
        decision: "accept",
      });
      const done = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) =>
            wave.id === waveId &&
            wave.status === "succeeded" &&
            wave.build?.cleanupPending !== undefined,
        ),
      );
      const wave = done.waves.find((item) => item.id === waveId)!;
      expect(wave.publishOutcome).toBe("published");
      expect(wave.waitReasons).toContain("cleanup_pending");
      expect(wave.build?.cleanupPending).toContain(workerCwd);
      expect(NodeFS.readFileSync(unknown, "utf8")).toBe("preserve after sealing\n");
      expect(NodeFS.readFileSync(NodePath.join(repo, "result.txt"), "utf8")).toBe("integrated\n");
    }),
  ),
);

it.live.each(["task", "allowedPaths"] as const)(
  "does not silently use a stale %s override for a Spec slice",
  (changed) =>
    withFixture(({ repo, baseSha, service, launched, pending }) =>
      Effect.gen(function* () {
        const current = {
          title: "One",
          task: "Current task",
          dependsOn: [],
          allowedPaths: ["src/**"],
        };
        yield* service.patchSpec({
          threadId,
          requestId: `stale-${changed}-spec`,
          patch: {
            blockId: "one",
            expectedBlockVersion: 0,
            value: { kind: "slice", content: current },
          },
        });
        const result = yield* service
          .startWave({
            threadId,
            requestId: `stale-${changed}-build`,
            kind: "build",
            intent: "Implement the Spec",
            target: { kind: "spec" },
            overrides: {
              slices: [
                {
                  id: "one",
                  ...current,
                  ...(changed === "task" ? { task: "Outdated task" } : {}),
                  ...(changed === "allowedPaths" ? { allowedPaths: ["legacy/**"] } : {}),
                  model: execute,
                },
              ],
              challenge,
              gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
            },
          })
          .pipe(Effect.result);
        let waveId: string | undefined;
        let control = false;
        if (Result.isFailure(result)) {
          expect(["invalid_request", "invalid_state", "revision_conflict", "forbidden"]).toContain(
            result.failure.code,
          );
          expect(result.failure.message).toMatch(/slice|spec/i);
          expect(yield* Queue.size(launched)).toBe(0);
          const accepted = yield* service.startWave({
            threadId,
            requestId: `current-${changed}-build`,
            kind: "build",
            intent: "Implement the Spec",
            target: { kind: "spec" },
            overrides: {
              slices: [{ id: "one", ...current, model: execute }],
              challenge,
              gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
            },
          });
          waveId = accepted.wave?.id;
          control = true;
        } else {
          waveId = result.success.wave?.id;
        }
        if (!waveId) throw new Error("Build did not return a wave");
        const worker = yield* takeWorker(service, launched, waveId);
        const packet = JSON.parse(worker.input.initialMessage!.text.split("\n").at(-1)!) as {
          slice: { task: string; allowedPaths: string[] };
        };
        expect(packet.slice).toMatchObject({
          task: current.task,
          allowedPaths: current.allowedPaths,
        });
        const cwd = checkoutFor(worker);
        const checkStalePath = changed === "allowedPaths" && !control;
        const dir = checkStalePath ? "legacy" : "src";
        NodeFS.mkdirSync(NodePath.join(cwd, dir));
        NodeFS.writeFileSync(NodePath.join(cwd, dir, "result.txt"), "result\n");
        yield* finishWorker(pending, worker);
        if (checkStalePath) {
          const blocked = yield* waitFor(service, (view) =>
            view.waves.some(
              (wave) => wave.id === waveId && wave.waitReasons.includes("worker_input"),
            ),
          );
          expect(findAction(blocked, waveId, "execute_gate")).toBeUndefined();
          expect(
            blocked.attempts.find((attempt) => attempt.childThreadId === worker.threadId),
          ).toMatchObject({
            status: "failed",
            error: expect.stringContaining("outside allowed paths"),
          });
          expect(NodeFS.readFileSync(NodePath.join(cwd, dir, "result.txt"), "utf8")).toBe(
            "result\n",
          );
        } else {
          const ready = yield* waitFor(
            service,
            (view) => !!findAction(view, waveId, "execute_gate"),
          );
          expect(findAction(ready, waveId, "execute_gate")).toBeDefined();
        }
        expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
      }),
    ),
);

it.live("invalidates a changed Spec input but not unrelated edits or new evidence", () =>
  withFixture(({ repo, baseDir, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      yield* service.patchSpec({
        threadId,
        requestId: "spec-one",
        patch: {
          blockId: "one",
          expectedBlockVersion: 0,
          value: { kind: "slice", content: { title: "One", task: "Implement", dependsOn: [] } },
        },
      });
      yield* service.patchSpec({
        threadId,
        requestId: "spec-other",
        patch: {
          blockId: "other",
          expectedBlockVersion: 0,
          value: { kind: "slice", content: { title: "Other", task: "Unrelated", dependsOn: [] } },
        },
      });
      const marker = NodePath.join(baseDir, "stale-gate-ran");
      const started = yield* service.startWave({
        threadId,
        requestId: "spec-build",
        kind: "build",
        intent: "Implement the selected slice",
        target: { kind: "block", blockId: "one" },
        overrides: {
          slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
          challenge,
          gate: {
            executable: process.execPath,
            args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "ran")`],
          },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const worker = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), "result.txt"), "implemented\n");
      yield* service.patchSpec({
        threadId,
        requestId: "spec-unrelated-edit",
        patch: {
          blockId: "other",
          expectedBlockVersion: 1,
          value: {
            kind: "slice",
            content: { title: "Other", task: "Updated unrelated task", dependsOn: [] },
          },
        },
      });
      yield* service.patchSpec({
        threadId,
        requestId: "spec-evidence",
        patch: {
          blockId: "evidence",
          expectedBlockVersion: 0,
          value: {
            kind: "evidence",
            content: {
              claim: "New evidence",
              source: { kind: "web", url: "https://example.test" },
            },
          },
        },
      });
      yield* finishWorker(pending, worker);
      const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
      const action = findAction(ready, waveId, "execute_gate")!;
      expect(ready.waves.find((wave) => wave.id === waveId)?.waitReasons).not.toContain(
        "input_changed",
      );
      yield* service.patchSpec({
        threadId,
        requestId: "spec-one-edit",
        patch: {
          blockId: "one",
          expectedBlockVersion: 1,
          value: { kind: "slice", content: { title: "One", task: "Changed task", dependsOn: [] } },
        },
      });
      const resolved = yield* service
        .resolveAction({ ...action, threadId, requestId: "stale-spec-gate", decision: "accept" })
        .pipe(Effect.result);
      if (Result.isFailure(resolved)) {
        expect(["forbidden", "invalid_state", "revision_conflict"]).toContain(
          resolved.failure.code,
        );
      } else {
        yield* waitFor(service, (view) =>
          view.waves.some(
            (wave) => wave.id === waveId && wave.waitReasons.includes("input_changed"),
          ),
        );
      }
      expect(NodeFS.existsSync(marker)).toBe(false);
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live("retries only the slice affected by a Spec edit while keeping an independent result", () =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      for (const id of ["one", "two"]) {
        yield* service.patchSpec({
          threadId,
          requestId: `selective-${id}`,
          patch: {
            blockId: id,
            expectedBlockVersion: 0,
            value: {
              kind: "slice",
              content: { title: id, task: `Implement ${id}`, dependsOn: [] },
            },
          },
        });
      }
      const started = yield* service.startWave({
        threadId,
        requestId: "selective-build",
        kind: "build",
        intent: "Implement both slices",
        target: { kind: "spec" },
        overrides: {
          participants: [execute],
          challenge,
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const workers = [
        yield* takeWorker(service, launched, waveId),
        yield* takeWorker(service, launched, waveId),
      ];
      const before = yield* service.get({ threadId });
      const workerFor = (slot: string) => {
        const attempt = before.attempts.find(
          (item) => item.waveId === waveId && item.slotId === slot,
        );
        const worker = workers.find((item) => item.threadId === attempt?.childThreadId);
        if (!worker) throw new Error(`Missing ${slot} worker`);
        return worker;
      };
      const changed = workerFor("one");
      const independent = workerFor("two");
      NodeFS.writeFileSync(NodePath.join(checkoutFor(changed), "one.txt"), "old work\n");
      NodeFS.writeFileSync(NodePath.join(checkoutFor(independent), "two.txt"), "independent\n");
      yield* service.patchSpec({
        threadId,
        requestId: "selective-edit",
        patch: {
          blockId: "one",
          expectedBlockVersion: 1,
          value: { kind: "slice", content: { title: "one", task: "Updated task", dependsOn: [] } },
        },
      });
      yield* finishWorker(pending, changed);
      yield* finishWorker(pending, independent);
      const blocked = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) =>
            wave.id === waveId &&
            wave.status === "waiting" &&
            wave.waitReasons.includes("input_changed"),
        ),
      );
      expect(
        blocked.attempts.find((attempt) => attempt.childThreadId === changed.threadId)?.status,
      ).toBe("stale");
      expect(
        blocked.attempts.find((attempt) => attempt.childThreadId === independent.threadId)?.status,
      ).toBe("succeeded");
      const wave = blocked.waves.find((item) => item.id === waveId)!;
      yield* service.control({
        threadId,
        requestId: "selective-retry",
        waveId,
        expectedRevision: wave.revision,
        command: "retry",
      });
      const retry = yield* takeWorker(service, launched, waveId);
      const after = yield* service.get({ threadId });
      expect(
        after.attempts.find((attempt) => attempt.childThreadId === retry.threadId)?.slotId,
      ).toBe("one");
      expect(yield* Queue.size(launched)).toBe(0);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(retry), "one.txt"), "updated work\n");
      yield* finishWorker(pending, retry);
      const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
      expect(ready.attempts.filter((attempt) => attempt.slotId === "two")).toHaveLength(1);
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live("retries a changed multi-dependency slice without rerunning its prerequisites", () =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      for (const slice of [
        { id: "a", title: "A", task: "Implement A", dependsOn: [] },
        { id: "b", title: "B", task: "Implement B", dependsOn: [] },
        { id: "c", title: "C", task: "Use A and B", dependsOn: ["a", "b"] },
        { id: "d", title: "D", task: "Use C", dependsOn: ["c"] },
      ]) {
        const { id, ...content } = slice;
        yield* service.patchSpec({
          threadId,
          requestId: `multi-retry-spec-${id}`,
          patch: {
            blockId: id,
            expectedBlockVersion: 0,
            value: { kind: "slice", content },
          },
        });
      }
      const started = yield* service.startWave({
        threadId,
        requestId: "multi-retry-build",
        kind: "build",
        intent: "Implement A and B, then C",
        target: { kind: "spec" },
        overrides: {
          participants: [execute],
          challenge,
          instructions: "Keep the original build instruction",
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const workers = [
        yield* takeWorker(service, launched, waveId),
        yield* takeWorker(service, launched, waveId),
      ];
      const launchedView = yield* service.get({ threadId });
      for (const slot of ["a", "b"]) {
        const attempt = launchedView.attempts.find(
          (item) => item.waveId === waveId && item.stage === "slice" && item.slotId === slot,
        );
        const worker = workers.find((item) => item.threadId === attempt?.childThreadId);
        if (!worker) throw new Error(`Missing ${slot} worker`);
        NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), `${slot}.txt`), `${slot} result\n`);
        yield* finishWorker(pending, worker);
      }
      const original = yield* takeWorker(service, launched, waveId);
      const originalCwd = checkoutFor(original);
      expect(NodeFS.readFileSync(NodePath.join(originalCwd, "a.txt"), "utf8")).toBe("a result\n");
      expect(NodeFS.readFileSync(NodePath.join(originalCwd, "b.txt"), "utf8")).toBe("b result\n");
      NodeFS.writeFileSync(NodePath.join(originalCwd, "stale.txt"), "old C\n");
      NodeFS.writeFileSync(NodePath.join(originalCwd, "c.txt"), "old C\n");
      yield* finishWorker(pending, original);
      const downstream = yield* takeWorker(service, launched, waveId);
      expect(NodeFS.readFileSync(NodePath.join(checkoutFor(downstream), "c.txt"), "utf8")).toBe(
        "old C\n",
      );
      const before = yield* service.get({ threadId });
      const prerequisites = before.attempts.filter(
        (attempt) =>
          attempt.waveId === waveId &&
          attempt.stage === "slice" &&
          ["a", "b"].includes(attempt.slotId),
      );
      expect(prerequisites).toHaveLength(2);
      expect(
        prerequisites.every((attempt) => attempt.status === "succeeded" && attempt.candidateId),
      ).toBe(true);
      yield* service.patchSpec({
        threadId,
        requestId: "multi-retry-edit-c",
        patch: {
          blockId: "c",
          expectedBlockVersion: 1,
          value: {
            kind: "slice",
            content: { title: "C", task: "Use A and B differently", dependsOn: ["a", "b"] },
          },
        },
      });
      yield* finishWorker(pending, downstream);
      const blocked = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) =>
            wave.id === waveId &&
            wave.status === "waiting" &&
            wave.waitReasons.includes("input_changed"),
        ),
      );
      expect(
        blocked.attempts.find((attempt) => attempt.childThreadId === original.threadId)?.status,
      ).toBe("stale");
      expect(
        blocked.attempts.find((attempt) => attempt.childThreadId === downstream.threadId)?.status,
      ).toBe("stale");
      expect(findAction(blocked, waveId, "execute_gate")).toBeUndefined();
      yield* service.control({
        threadId,
        requestId: "multi-retry-c",
        waveId,
        expectedRevision: blocked.waves.find((wave) => wave.id === waveId)!.revision,
        command: "retry",
      });
      const retried = yield* takeWorker(service, launched, waveId);
      const after = yield* service.get({ threadId });
      expect(
        after.attempts.find((attempt) => attempt.childThreadId === retried.threadId),
      ).toMatchObject({ stage: "slice", slotId: "c", generation: 2 });
      for (const prior of prerequisites) {
        const attempts = after.attempts.filter(
          (attempt) =>
            attempt.waveId === waveId &&
            attempt.stage === "slice" &&
            attempt.slotId === prior.slotId,
        );
        expect(attempts).toHaveLength(1);
        expect(attempts[0]).toMatchObject({
          id: prior.id,
          status: "succeeded",
          candidateId: prior.candidateId,
        });
      }
      expect(yield* Queue.size(launched)).toBe(0);
      const packet = JSON.parse(retried.input.initialMessage!.text.split("\n").at(-1)!) as {
        request: string;
        slice: { task: string; dependsOn: string[] };
      };
      expect(packet.slice).toMatchObject({
        task: "Use A and B differently",
        dependsOn: ["a", "b"],
      });
      expect(JSON.parse(packet.request)).toMatchObject({
        intent: "Implement A and B, then C",
        instructions: "Keep the original build instruction",
      });
      const cwd = checkoutFor(retried);
      expect(NodeFS.readFileSync(NodePath.join(cwd, "a.txt"), "utf8")).toBe("a result\n");
      expect(NodeFS.readFileSync(NodePath.join(cwd, "b.txt"), "utf8")).toBe("b result\n");
      expect(NodeFS.existsSync(NodePath.join(cwd, "stale.txt"))).toBe(false);
      NodeFS.writeFileSync(NodePath.join(cwd, "c.txt"), "new C\n");
      yield* finishWorker(pending, retried);
      const retriedDownstream = yield* takeWorker(service, launched, waveId);
      const downstreamView = yield* service.get({ threadId });
      expect(
        downstreamView.attempts.find(
          (attempt) => attempt.childThreadId === retriedDownstream.threadId,
        ),
      ).toMatchObject({ stage: "slice", slotId: "d", generation: 2 });
      const downstreamCwd = checkoutFor(retriedDownstream);
      expect(NodeFS.readFileSync(NodePath.join(downstreamCwd, "c.txt"), "utf8")).toBe("new C\n");
      expect(NodeFS.existsSync(NodePath.join(downstreamCwd, "stale.txt"))).toBe(false);
      const downstreamPacket = JSON.parse(
        retriedDownstream.input.initialMessage!.text.split("\n").at(-1)!,
      ) as { request: string };
      expect(JSON.parse(downstreamPacket.request)).toMatchObject({
        instructions: "Keep the original build instruction",
      });
      NodeFS.writeFileSync(NodePath.join(downstreamCwd, "d.txt"), "new D\n");
      yield* finishWorker(pending, retriedDownstream);
      const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
      const sha = ready.waves.find((wave) => wave.id === waveId)!.build!.gate.sha!;
      expect(git(repo, "show", `${sha}:a.txt`)).toBe("a result");
      expect(git(repo, "show", `${sha}:b.txt`)).toBe("b result");
      expect(git(repo, "show", `${sha}:c.txt`)).toBe("new C");
      expect(git(repo, "show", `${sha}:d.txt`)).toBe("new D");
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);

it.live.each([
  { reason: "a repeated P0 fingerprint", repeats: true, repairs: 1, severity: "p0" },
  { reason: "the two-round P1 limit", repeats: false, repairs: 2, severity: "p1" },
] as const)("stops automatic repairs at $reason", ({ repeats, repairs, severity }) =>
  withFixture(({ repo, baseSha, service, launched, pending }) =>
    Effect.gen(function* () {
      const started = yield* service.startWave({
        threadId,
        requestId: `build-cap-${repeats}`,
        kind: "build",
        intent: "Repair only within the budget",
        overrides: {
          slices: [{ id: "one", title: "One", task: "Implement", dependsOn: [], model: execute }],
          challenge,
          maxAutoFixRounds: 2,
          gate: { executable: process.execPath, args: ["-e", "process.exit(0)"] },
        },
      });
      const waveId = started.wave?.id;
      if (!waveId) throw new Error("Build did not return a wave");
      const worker = yield* takeWorker(service, launched, waveId);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), "result.txt"), "initial\n");
      yield* finishWorker(pending, worker);
      const gatedShas: string[] = [];
      for (let round = 0; round <= repairs; round++) {
        const ready = yield* waitFor(service, (view) => !!findAction(view, waveId, "execute_gate"));
        const action = findAction(ready, waveId, "execute_gate")!;
        yield* service.resolveAction({
          ...action,
          threadId,
          requestId: `cap-${repeats}-gate-${round}`,
          decision: "accept",
        });
        const audit = yield* takeWorker(service, launched, waveId);
        expect(audit.input.modelSelection).toMatchObject(challenge);
        const gate = (yield* service.get({ threadId })).waves.find((wave) => wave.id === waveId)
          ?.build?.gate;
        if (!gate?.sha) throw new Error("Gate did not record its source SHA");
        gatedShas.push(gate.sha);
        yield* finishWorker(pending, audit, {
          findings: [
            {
              severity,
              file: "result.txt",
              line: 1,
              title: "Still invalid",
              evidence: "The result remains invalid.",
              suggestion: "Repair the result.",
              fingerprint: repeats ? "same-defect" : `defect-${round}`,
            },
          ],
        });
        if (round < repairs) {
          const repair = yield* takeWorker(service, launched, waveId);
          expect(repair.input.modelSelection).toMatchObject(execute);
          NodeFS.writeFileSync(
            NodePath.join(checkoutFor(repair), "result.txt"),
            `repair ${round}\n`,
          );
          yield* finishWorker(pending, repair);
        }
      }
      const stopped = yield* waitFor(service, (view) =>
        view.waves.some(
          (wave) =>
            wave.id === waveId &&
            (wave.status === "failed" ||
              wave.waitReasons.includes("budget_exhausted") ||
              wave.waitReasons.includes("user_decision") ||
              !!wave.build?.error),
        ),
      );
      expect(stopped.waves.find((wave) => wave.id === waveId)?.build?.fixRound).toBe(repairs);
      expect(new Set(gatedShas).size).toBe(repairs + 1);
      expect(findAction(stopped, waveId, "publish_checkout")).toBeUndefined();
      expect(findAction(stopped, waveId, "resolve_decision")).toBeDefined();
      expect(yield* Queue.size(launched)).toBe(0);
      expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
    }),
  ),
);
