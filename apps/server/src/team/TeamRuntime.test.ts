// oxlint-disable effecttsgo/node-builtin-import -- The runtime fixture exercises real Git checkouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  AuthTerminalReadScope,
  NodeId,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ServerProvider,
  ThreadId,
  WS_METHODS,
  type TeamFrame,
  type TeamEvent,
  type TeamNodeState,
  type TeamSnapshot,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { makeRun } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as WorktreeSetupTracker from "../project/WorktreeSetupTracker.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TextGeneration from "../textGeneration/TextGeneration.ts";
import * as VcsStatusBroadcaster from "../vcs/VcsStatusBroadcaster.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import type * as TeamRecovery from "./TeamRecovery.ts";
import * as TeamRpcHandlers from "./TeamRpcHandlers.ts";
import * as TeamRuntime from "./TeamRuntime.ts";
import * as TeamStore from "./TeamStore.ts";

const threadId = ThreadId.make("thread:team-runtime");
const workerId = ThreadId.make("thread:team-worker");
const projectId = ProjectId.make("project:team-runtime");
const teamId = "team-runtime";
const now = "2026-11-01T00:00:00.000Z";
const provider = Schema.decodeSync(ServerProvider)({
  instanceId: "codex",
  driver: "codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: now,
  models: [{ slug: "gpt-5", name: "Test model", isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

const nodeState = (status: TeamNodeState["status"]): TeamNodeState => ({
  status,
  childThreadId: status === "running" ? workerId : null,
  resolvedModel: null,
  basedOnReqVersion: 1,
  stale: false,
  attempt: status === "running" ? 1 : 0,
  reworkCount: 0,
  startedAt: status === "running" ? now : null,
  completedAt: null,
});

const snapshot = (status: TeamSnapshot["status"] = "planning"): TeamSnapshot => ({
  teamId,
  parentThreadId: threadId,
  projectId,
  status,
  reqVersion: 1,
  revision: 1,
  seq: 0,
  ledger: {
    reqVersion: 1,
    goal: "Ship the feature",
    constraints: {},
    contracts: {},
    facts: {},
    stepArtifacts: {},
    amendments: [],
  },
  dag: { phases: [] },
  nodeStates: {},
  pendingWorkerRequests: [],
  pendingActions: [],
  integration: null,
  afterTurnItemId: null,
  anchorRunId: null,
  createdAt: now,
  completedAt: null,
});

const context = (root: string): TeamRecovery.TeamContext => ({
  root,
  checkouts: [],
  grants: [],
  workers: {},
  conflict: null,
  resolverAttempts: 0,
  finishRequested: false,
  milestones: [],
  approvedScripts: {},
  changes: [],
});

const worker = (root: string, runId: RunId | null): TeamRecovery.Worker => ({
  nodeId: "worker",
  attempt: 1,
  threadId: workerId,
  runId,
  cwd: root,
  baseHeadSha: "base",
  bases: [],
  resolver: false,
  isolated: false,
  fallback: 0,
  model: { instanceId: ProviderInstanceId.make("codex"), model: "test" },
  runtimeMode: "full-access",
  interactionMode: "default",
  profile: {
    enabled: true,
    primary: null,
    fallbacks: [],
    workspace: "shared",
    writePolicy: "allow",
    allowedPaths: [],
    tools: { browser: false, device: false, delegate: false },
  },
});

const workerDag: TeamSnapshot["dag"] = {
  phases: [
    {
      id: "build",
      title: "Build",
      nodes: [
        {
          id: "worker",
          kind: "agent",
          title: "Worker",
          capability: "coder",
          task: "Implement",
          isolation: "shared",
          dependsOn: [],
        },
      ],
    },
  ],
};

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-runtime-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const git = (cwd: string, ...args: readonly string[]) =>
  NodeChildProcess.execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
  }).trimEnd();

const withRuntime = <A, E, R>(
  run: (fixture: {
    readonly root: string;
    readonly sent: Queue.Queue<ThreadManagement.ThreadManagementSendInput & { runId: RunId }>;
    readonly turns: Map<RunId, ReturnType<typeof makeRun>>;
    readonly prompts: Queue.Queue<string>;
    readonly notices: Queue.Queue<unknown>;
    readonly workerLookups: Queue.Queue<ThreadId>;
    readonly launches: Queue.Queue<ThreadLaunch.ThreadLaunchInput>;
    readonly archived: Queue.Queue<ThreadId>;
    readonly completeWorker: Effect.Effect<void>;
  }) => Effect.Effect<A, E, R>,
  options: { readonly git?: boolean } = {},
) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const sent = yield* Queue.unbounded<
      ThreadManagement.ThreadManagementSendInput & { runId: RunId }
    >();
    const turns = new Map<RunId, ReturnType<typeof makeRun>>();
    const receipts = new Set<string>();
    const prompts = yield* Queue.unbounded<string>();
    const notices = yield* Queue.unbounded<unknown>();
    const workerLookups = yield* Queue.unbounded<ThreadId>();
    const launches = yield* Queue.unbounded<ThreadLaunch.ThreadLaunchInput>();
    const archived = yield* Queue.unbounded<ThreadId>();
    const root = options.git ? NodePath.join(config.baseDir, "repo") : config.stateDir;
    if (options.git) {
      NodeFS.mkdirSync(root);
      git(root, "init", "-q", "-b", "main");
      git(root, "config", "user.name", "Team Test");
      git(root, "config", "user.email", "team@example.test");
      NodeFS.writeFileSync(NodePath.join(root, "base.txt"), "base\n");
      git(root, "add", ".");
      git(root, "commit", "-qm", "base");
    }
    const shell = {
      ...McpToolAccessTestkit.liveThreadShell(threadId, { activeRunId: null }),
      projectId,
    };
    const projection = McpToolAccessTestkit.idleThreadProjection(shell);
    const at = DateTime.makeUnsafe(now);
    const children = new Map<
      ThreadId,
      {
        shell: ReturnType<typeof McpToolAccessTestkit.liveThreadShell>;
        run: ReturnType<typeof makeRun>;
        completed: boolean;
      }
    >();
    const completeWorker = Effect.sync(() => {
      for (const child of children.values()) child.completed = true;
    });
    const threads = {
      getThreadShell: (id: ThreadId) =>
        id === threadId
          ? Effect.succeed({
              ...shell,
              latestRunId: Array.from(turns.keys()).at(-1) ?? null,
              activeRunId:
                Array.from(turns.values()).findLast((turn) => turn.status === "running")?.id ??
                null,
            })
          : children.has(id)
            ? Effect.succeed(children.get(id)!.shell)
            : Queue.offer(workerLookups, id).pipe(Effect.as(null)),
      getThreadSnapshotWindow: () => Effect.succeed({ projection: { visibleTurnItems: [] } }),
      getThreadRecords: (id: ThreadId) =>
        Effect.sync(() => {
          const child = children.get(id);
          if (!child) return { ...projection, runs: Array.from(turns.values()) };
          return {
            ...McpToolAccessTestkit.idleThreadProjection(child.shell),
            runs: [child.run],
            runtimeRequests: !child.completed
              ? [
                  {
                    id: RuntimeRequestId.make("worker-approval"),
                    nodeId: NodeId.make("approval-node"),
                    providerTurnId: null,
                    nativeRequestRef: null,
                    kind: "command" as const,
                    status: "pending" as const,
                    responseCapability: {
                      type: "live" as const,
                      providerSessionId: ProviderSessionId.make("worker-session"),
                    },
                    createdAt: at,
                    resolvedAt: null,
                  },
                ]
              : [],
          };
        }),
      getShellSnapshot: () => Effect.succeed({ threads: [], archivedThreads: [] }),
      waitForThread: ({ threadId }: ThreadManagement.ThreadManagementWaitInput) =>
        Effect.sync(() => {
          const child = children.get(threadId);
          if (!child?.completed) return { run: null, timedOut: true };
          return { run: child.run, timedOut: false };
        }),
      hasReceipt: (id: string) => Effect.succeed(receipts.has(id)),
      sendToThread: (input: ThreadManagement.ThreadManagementSendInput) =>
        Effect.gen(function* () {
          const runId = RunId.make("run:" + input.messageId);
          const turn = makeRun(input.threadId, runId, at, {
            userMessageId: input.messageId,
            status: "running",
          });
          turns.set(runId, turn);
          receipts.add(input.commandId);
          yield* Queue.offer(sent, { ...input, runId });
          return { run: turn };
        }),
      dispatch: (input: { type: string; threadId: ThreadId }) =>
        input.type === "thread.archive" ? Queue.offer(archived, input.threadId) : Effect.void,
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const project = { id: projectId, workspaceRoot: root, scripts: [] };
    const dependencies = Layer.mergeAll(
      Layer.succeed(ThreadManagement.ThreadManagementService, threads),
      Layer.succeed(ProjectService.ProjectService, {
        getById: () => Effect.succeedSome(project),
        snapshot: Effect.succeed({ projects: [] }),
      } as unknown as ProjectService.ProjectService["Service"]),
      ServerSettings.layerTest(),
      Layer.succeed(WorktreeSetupTracker.WorktreeSetupTracker, {
        awaitWorkspaceRelease: () => Effect.void,
        workspaceFailure: () => Effect.succeed(null),
      } as unknown as WorktreeSetupTracker.WorktreeSetupTracker["Service"]),
      Layer.succeed(WorkspaceFolders.WorkspaceFolders, {
        forThread: () => Effect.succeed({ folders: [], extraRoots: [] }),
      } as unknown as WorkspaceFolders.WorkspaceFolders["Service"]),
      Layer.succeed(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed(options.git ? [provider] : []),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        list: () => Effect.succeed(options.git ? [provider.instanceId] : []),
      } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
      Layer.succeed(ThreadLaunch.ThreadLaunchService, {
        launch: (input: ThreadLaunch.ThreadLaunchInput) =>
          Effect.gen(function* () {
            if (options.git) {
              if (
                !input.threadId ||
                !input.initialMessage?.messageId ||
                input.workspaceStrategy.type !== "existing_worktree"
              )
                throw new Error("Missing worker launch identity");
              const cwd = input.workspaceStrategy.worktreePath;
              const filename = input.title === "Implement" ? "result.txt" : input.title + ".txt";
              NodeFS.writeFileSync(NodePath.join(cwd, filename), "from worker\n");
              const childShell = {
                ...McpToolAccessTestkit.liveThreadShell(input.threadId, { activeRunId: null }),
                projectId,
                worktreePath: cwd,
                activityRunStatus: null,
                lineage: {
                  rootThreadId: threadId,
                  parentThreadId: threadId,
                  relationshipToParent: "subagent" as const,
                  teamWorker: true,
                },
              };
              const childRun = makeRun(input.threadId, RunId.make("run:" + input.threadId), at, {
                userMessageId: input.initialMessage.messageId,
                output: {
                  value: {
                    status: "success",
                    basedOnReqVersion: 1,
                    summary: "Implemented the result",
                    facts: { result: "ready" },
                    artifacts: [filename],
                  },
                  submittedAt: now,
                },
              });
              children.set(input.threadId, { shell: childShell, run: childRun, completed: false });
              yield* Queue.offer(launches, input);
              return {
                projection: {
                  ...McpToolAccessTestkit.idleThreadProjection(childShell),
                  runs: [childRun],
                },
              };
            }
            throw new Error("Unexpected launch outside a Git fixture");
          }),
      } as unknown as ThreadLaunch.ThreadLaunchService["Service"]),
      Layer.succeed(ProjectionStore.ProjectionStoreV2, {
        getNextTurnItemOrdinal: () => Effect.succeed(42),
      } as unknown as ProjectionStore.ProjectionStoreV2["Service"]),
      Layer.succeed(EventSink.EventSinkV2, {
        write: (input: unknown) => Queue.offer(notices, input),
      } as unknown as EventSink.EventSinkV2["Service"]),
      Layer.succeed(TextGeneration.TextGeneration, {
        generateTranscriptionPostProcessing: (input: { prompt: string }) =>
          Queue.offer(prompts, input.prompt).pipe(
            Effect.as({ transcription: "The team is planning." }),
          ),
      } as unknown as TextGeneration.TextGeneration["Service"]),
      Layer.succeed(VcsStatusBroadcaster.VcsStatusBroadcaster, {
        refreshStatus: () => Effect.void,
      } as unknown as VcsStatusBroadcaster.VcsStatusBroadcaster["Service"]),
      Layer.succeed(GitWorkflowService.GitWorkflowService, {
        repositoryRoot: (cwd: string) => Effect.succeed(cwd),
      } as unknown as GitWorkflowService.GitWorkflowService["Service"]),
      Layer.succeed(TaskFolders.TaskFolders, {
        find: () => Effect.succeed(null),
      } as unknown as TaskFolders.TaskFolders["Service"]),
    );
    return yield* run({
      root,
      sent,
      turns,
      prompts,
      notices,
      workerLookups,
      launches,
      archived,
      completeWorker,
    }).pipe(
      Effect.provide(
        Layer.mergeAll(TeamRuntime.layer, TeamArtifacts.layer).pipe(
          Layer.provideMerge(dependencies),
        ),
      ),
    );
  }).pipe(Effect.provide(TeamStore.layer.pipe(Layer.provideMerge(layerTest))), Effect.scoped);

describe("TeamRuntime", () => {
  it.live("requires approval before running a repository-provided named gate", () =>
    withRuntime(
      ({ root }) =>
        Effect.gen(function* () {
          NodeFS.writeFileSync(
            NodePath.join(root, "t3.json"),
            JSON.stringify({
              scripts: [
                { name: "verify", command: "node --version" },
                { name: "compound", command: "node --version && echo done" },
              ],
            }),
          );
          git(root, "add", "t3.json");
          git(root, "commit", "-qm", "add verification script");

          const runtime = yield* TeamRuntime.TeamRuntime;
          const store = yield* TeamStore.TeamStore;
          const { stateDir } = yield* ServerConfig.ServerConfig;
          const frames = yield* Queue.unbounded<TeamFrame>();
          yield* runtime.subscribe({ threadId }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Queue.take(frames);

          const started = yield* runtime.start({
            threadId,
            requestId: "start-named-gate",
            goal: "Verify",
          });
          expect(yield* runtime.mcp.read({ threadId })).toMatchObject({ gateIds: ["verify"] });
          const invalidGate = (
            operation: "plan" | "amend",
            expectedRevision: number,
            gate: object,
          ) => {
            const dag = {
              phases: [
                {
                  id: "verify",
                  title: "Verify",
                  nodes: [{ id: "gate", title: "Verify", kind: "gate", dependsOn: [], ...gate }],
                },
              ],
            };
            return runtime.mcp
              .apply({
                threadId,
                clientRequestId: operation + JSON.stringify(gate),
                operation,
                expectedRevision,
                json: JSON.stringify(
                  operation === "plan" ? dag : { dag, summary: "Replace verification" },
                ),
              })
              .pipe(Effect.flip);
          };
          for (const gateId of ["unknown", "compound"]) {
            expect(yield* invalidGate("plan", started.revision, { gateId })).toMatchObject({
              code: "invalid_request",
              message: expect.stringContaining("gateId"),
            });
          }
          yield* runtime.mcp.apply({
            threadId,
            clientRequestId: "plan-named-gate",
            operation: "plan",
            expectedRevision: started.revision,
            json: JSON.stringify({
              phases: [
                {
                  id: "verify",
                  title: "Verify",
                  nodes: [
                    { id: "gate", title: "Verify", kind: "gate", gateId: "verify", dependsOn: [] },
                  ],
                },
              ],
            }),
          });
          const gateChange = yield* Stream.fromQueue(frames).pipe(
            Stream.filter(
              (frame) =>
                frame.type === "delta" &&
                frame.event.type === "changed" &&
                ["paused_approval", "paused", "verifying"].includes(frame.event.status),
            ),
            Stream.runHead,
          );
          expect(gateChange).toMatchObject({
            _tag: "Some",
            value: { event: { status: "paused_approval" } },
          });
          const gated = (yield* runtime.get({ threadId })).activeRun;
          expect(gated).toMatchObject({
            status: "paused_approval",
            pendingActions: [
              {
                kind: "gate_command",
                nodeId: "gate",
                executable: "node",
                args: ["--version"],
                cwd: "integration",
              },
            ],
            nodeStates: { gate: { status: "pending", attempt: 0 } },
          });
          if (!gated) throw new Error("Missing gated run");
          expect(
            yield* invalidGate("amend", gated.revision, {
              command: { executable: "node", args: ["--version"], cwd: "worktree" },
            }),
          ).toMatchObject({
            code: "invalid_request",
            message: expect.stringContaining("dependsOn"),
          });
          expect(yield* invalidGate("amend", gated.revision, { gateId: "compound" })).toMatchObject(
            {
              code: "invalid_request",
              message: expect.stringContaining("gateId"),
            },
          );
          expect((yield* runtime.get({ threadId })).activeRun).toEqual(gated);
          expect(gated.nodeStates.gate?.gate).toBeUndefined();
          expect(yield* store.listPendingEffects(started.teamId)).not.toContainEqual(
            expect.objectContaining({ kind: "gate" }),
          );
          expect(
            NodeFS.existsSync(
              NodePath.join(stateDir, "team-runs", "artifacts", started.teamId, "gates"),
            ),
          ).toBe(false);
        }),
      { git: true },
    ),
  );

  it.live("launches isolated work past a waiting shared node and keeps independent results", () =>
    withRuntime(
      ({ launches, completeWorker }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const started = yield* runtime.start({ threadId, requestId: "parallel", goal: "Build" });
          const agent = (id: string, isolation: "shared" | "worktree") => ({
            id,
            title: id,
            kind: "agent" as const,
            capability: "coder",
            isolation,
            task: "Build",
            dependsOn: [],
            reads: ["constraints.platform"],
          });
          const isolated = agent("worker", "worktree");
          const shared = agent("ahead", "shared");
          const dag = (nodes: readonly (typeof isolated)[]) => ({
            phases: [{ id: "build", title: "Build", nodes }],
          });
          yield* runtime.mcp.apply({
            threadId,
            clientRequestId: "plan",
            operation: "plan",
            expectedRevision: started.revision,
            json: JSON.stringify(dag([isolated])),
          });
          const first = yield* Queue.take(launches);
          const running = (yield* runtime.get({ threadId })).activeRun!;
          expect(running.nodeStates.worker?.childThreadId).toBe(first.threadId);
          yield* runtime.mcp.apply({
            threadId,
            clientRequestId: "amend",
            operation: "amend",
            expectedRevision: running.revision,
            json: JSON.stringify({
              summary: "Add shared work and an independent review",
              dag: dag([shared, isolated, agent("review", "worktree")]),
            }),
          });
          const second = yield* Queue.take(launches);
          expect(second.title).toBe("review");
          yield* completeWorker;
          yield* runtime.recover;
          const third = yield* Queue.take(launches);
          expect(third.title).toBe("ahead");
          const current = (yield* runtime.get({ threadId })).activeRun!;
          for (const id of ["worker", "review"]) {
            expect(current.nodeStates[id]).toMatchObject({
              status: "succeeded",
              attempt: 1,
              reworkCount: 0,
              output: { summary: "Implemented the result", artifacts: [id + ".txt"] },
            });
            expect(
              NodeFS.readFileSync(
                NodePath.join(current.integration!.worktreePath, id + ".txt"),
                "utf8",
              ),
            ).toBe("from worker\n");
          }
        }),
      { git: true },
    ),
  );

  it.live(
    "requires rework when a non-head unsettled prerequisite reopens behind another head",
    () =>
      withRuntime(
        ({ launches, completeWorker }) =>
          Effect.gen(function* () {
            const runtime = yield* TeamRuntime.TeamRuntime;
            const started = yield* runtime.start({
              threadId,
              requestId: "dep-order",
              goal: "Build",
            });
            const agent = (
              id: string,
              isolation: "shared" | "worktree",
              dependsOn: readonly string[] = [],
              reads: readonly string[] = ["constraints.platform"],
            ) => ({
              id,
              title: id,
              kind: "agent" as const,
              capability: "coder",
              isolation,
              task: "Build",
              dependsOn,
              reads,
            });
            const dag = (nodes: readonly ReturnType<typeof agent>[]) => ({
              phases: [{ id: "build", title: "Build", nodes }],
            });
            yield* runtime.mcp.apply({
              threadId,
              clientRequestId: "plan-dep-order",
              operation: "plan",
              expectedRevision: started.revision,
              json: JSON.stringify(
                dag([
                  agent("b_base", "worktree", [], ["constraints.base"]),
                  agent("c_child", "worktree", ["b_base"]),
                ]),
              ),
            });
            const first = yield* Queue.take(launches);
            expect(first.title).toBe("b_base");
            yield* completeWorker;
            yield* runtime.recover;
            const second = yield* Queue.take(launches);
            expect(second.title).toBe("c_child");
            const running = (yield* runtime.get({ threadId })).activeRun!;
            yield* runtime.mcp.apply({
              threadId,
              clientRequestId: "amend-dep-order",
              operation: "amend",
              expectedRevision: running.revision,
              json: JSON.stringify({
                summary: "Add independent shared work and reopen b_base",
                constraints: { base: "v2" },
                dag: dag([
                  agent("a_shared", "shared"),
                  agent("b_base", "shared", [], ["constraints.base"]),
                  agent("c_child", "worktree", ["b_base"]),
                ]),
              }),
            });
            // c_child finishes while both head (a_shared) and its prerequisite (b_base) are unsettled.
            // c_child must be marked for rework rather than succeeding ahead of b_base.
            yield* completeWorker;
            yield* runtime.recover;
            const third = yield* Queue.take(launches);
            expect(third.title).toBe("a_shared");
            const mid = (yield* runtime.get({ threadId })).activeRun!;
            const history = yield* runtime.history({ threadId, teamId: started.teamId });
            expect(history.attempts).toContainEqual(
              expect.objectContaining({
                nodeId: "c_child",
                status: "blocked",
                attempt: 1,
                reason: "stale",
                startedAt: expect.any(String),
                completedAt: expect.any(String),
                childThreadId: expect.any(String),
                resolvedModel: expect.any(Object),
              }),
            );
            expect(history.events).toContainEqual(
              expect.objectContaining({ kind: "node_rework_triggered", nodeId: "c_child" }),
            );
            expect(mid.nodeStates.b_base?.status).toBe("pending");
            expect(mid.nodeStates.c_child).toMatchObject({
              status: "pending",
              stale: true,
              reworkCount: 1,
            });
            yield* completeWorker;
            yield* runtime.recover;
            const fourth = yield* Queue.take(launches);
            expect(fourth.title).toBe("b_base");
            expect((yield* runtime.get({ threadId })).activeRun?.nodeStates.a_shared?.status).toBe(
              "succeeded",
            );
          }),
        { git: true },
      ),
  );

  it.live("records a conflicting merge without publishing or losing either worker's diff", () =>
    withRuntime(
      ({ root, launches, completeWorker }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const started = yield* runtime.start({
            threadId,
            requestId: "conflict",
            goal: "Edit base",
          });
          const ref = { threadId, teamId: started.teamId };
          const blocked = yield* Queue.unbounded<void>();
          yield* runtime.subscribe({ threadId }).pipe(
            Stream.runForEach((frame) =>
              frame.type === "delta" &&
              frame.event.type === "changed" &&
              frame.event.changes.status === "paused_conflict"
                ? Queue.offer(blocked, undefined)
                : Effect.void,
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* runtime.mcp.apply({
            threadId,
            clientRequestId: "conflicting-plan",
            operation: "plan",
            expectedRevision: started.revision,
            json: JSON.stringify({
              phases: [
                {
                  id: "edit",
                  title: "Edit",
                  nodes: ["left", "right"].map((id) => ({
                    ...workerDag.phases[0]!.nodes[0]!,
                    id,
                    title: id,
                    isolation: "worktree",
                  })),
                },
              ],
            }),
          });
          for (const name of ["left", "right"]) {
            const { workspaceStrategy, title } = yield* Queue.take(launches);
            expect(title).toBe(name);
            if (workspaceStrategy.type !== "existing_worktree") throw new Error("Missing checkout");
            NodeFS.writeFileSync(
              NodePath.join(workspaceStrategy.worktreePath, "base.txt"),
              name + "\n",
            );
          }
          yield* completeWorker;
          yield* runtime.recover;
          yield* Queue.take(blocked);
          const paused = (yield* runtime.get(ref)).activeRun!;
          expect(paused).toMatchObject({
            status: "paused_conflict",
            publishOutcome: "conflict",
            integration: { conflictedFiles: ["base.txt"], publishOutcome: "conflict" },
          });
          const history = yield* runtime.history(ref);
          expect(history.events.map((entry) => [entry.kind, entry.nodeId])).toEqual([
            ["run_started", null],
            ["merge_started", "left"],
            ["merge_completed", "left"],
            ["merge_started", "right"],
            ["merge_conflict", "right"],
          ]);
          const diffStats = { filesChanged: 2, additions: 2, deletions: 1 };
          expect(history.attempts).toMatchObject([
            { nodeId: "left", status: "succeeded", diffStats },
            { nodeId: "right", status: "blocked", reason: "merge_conflict", diffStats },
          ]);
          const integrationPath = paused.integration!.worktreePath;
          NodeFS.writeFileSync(NodePath.join(integrationPath, "base.txt"), "left+right\n");
          git(integrationPath, "add", "base.txt");
          yield* runtime.command({
            threadId,
            teamId: paused.teamId,
            requestId: "resolve-manual-1",
            expectedRevision: paused.revision,
            command: { type: "resolveConflict", strategy: "manual" },
          });
          const resolvedRun = (yield* runtime.get(ref)).activeRun!;
          expect(resolvedRun.nodeStates.right?.status).toBe("succeeded");
          const resolvedHistory = yield* runtime.history(ref);
          expect(resolvedHistory.events.map((entry) => [entry.kind, entry.nodeId])).toEqual([
            ["run_started", null],
            ["merge_started", "left"],
            ["merge_completed", "left"],
            ["merge_started", "right"],
            ["merge_conflict", "right"],
            ["merge_completed", "right"],
          ]);
          expect(resolvedHistory.attempts).toMatchObject([
            { nodeId: "left", status: "succeeded", diffStats },
            { nodeId: "right", status: "succeeded", reason: null, diffStats },
          ]);
          expect(git(root, "status", "--porcelain")).toBe("");
        }),
      { git: true },
    ),
  );

  it.live("runs, verifies, approves and publishes an isolated worker before archiving", () =>
    withRuntime(
      ({ root, sent, launches, archived, completeWorker }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const frames = yield* Queue.unbounded<TeamFrame>();
          yield* runtime.subscribe({ threadId }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped({ startImmediately: true }),
          );
          yield* Queue.take(frames);
          const nextChange = (
            matches: (event: Extract<TeamEvent, { type: "changed" }>) => boolean,
          ) =>
            Effect.gen(function* () {
              while (true) {
                const frame = yield* Queue.take(frames);
                if (
                  frame.type === "delta" &&
                  frame.event.type === "changed" &&
                  matches(frame.event)
                )
                  return frame.event;
              }
            });
          const baseHead = git(root, "rev-parse", "HEAD");
          const unchangedParent = () => {
            expect(git(root, "rev-parse", "HEAD")).toBe(baseHead);
            expect(git(root, "status", "--porcelain=v1")).toBe("");
            expect(NodeFS.readFileSync(NodePath.join(root, "base.txt"), "utf8")).toBe("base\n");
            expect(NodeFS.existsSync(NodePath.join(root, "result.txt"))).toBe(false);
          };

          const started = yield* runtime.start({ threadId, requestId: "start-git", goal: "Build" });
          expect((yield* Queue.take(sent)).text).toContain("Create the initial plan now.");
          const plan = {
            threadId,
            clientRequestId: "plan-git",
            operation: "plan" as const,
            expectedRevision: started.revision,
            json: JSON.stringify({
              phases: [
                {
                  id: "build",
                  title: "Build and verify",
                  nodes: [
                    {
                      id: "worker",
                      title: "Implement",
                      kind: "agent",
                      capability: "coder",
                      task: "Write the result",
                      isolation: "worktree",
                      dependsOn: [],
                    },
                    {
                      id: "gate",
                      title: "Verify result",
                      kind: "gate",
                      dependsOn: ["worker"],
                      command: {
                        executable: process.execPath,
                        args: [
                          "-e",
                          "const fs = require('node:fs'); if (fs.readFileSync('result.txt', 'utf8') !== 'from worker\\n') process.exit(1); process.stdout.write('verified\\n')",
                        ],
                        cwd: "integration",
                      },
                    },
                  ],
                },
              ],
            }),
          };
          const planned = yield* runtime.mcp.apply(plan);
          expect(yield* runtime.mcp.apply(plan)).toEqual(planned);
          const launched = yield* Queue.take(launches);
          expect(launched).toMatchObject({
            projectId,
            teamCoordinatorId: threadId,
            workspaceStrategy: { type: "existing_worktree" },
            initialMessage: {
              outputSchema: {
                type: "object",
                required: expect.arrayContaining(["status", "basedOnReqVersion", "summary"]),
              },
            },
          });

          yield* nextChange(
            (event) =>
              event.changes.pendingWorkerRequests?.some(
                (request) => request.requestId === "worker-approval",
              ) ?? false,
          );
          const waiting = (yield* runtime.get({ threadId })).activeRun;
          expect(waiting).toMatchObject({
            nodeStates: { worker: { status: "running", attempt: 1 } },
            pendingWorkerRequests: [
              {
                childThreadId: launched.threadId,
                requestId: "worker-approval",
                kind: "command",
                blocking: true,
              },
            ],
          });
          unchangedParent();
          yield* completeWorker;
          yield* runtime.recover;
          yield* runtime.recover;

          yield* nextChange(
            (event) =>
              event.changes.pendingActions?.some((action) => action.kind === "gate_command") ??
              false,
          );
          const gated = (yield* runtime.get({ threadId })).activeRun;
          if (!gated) throw new Error("Missing run awaiting gate approval");
          const gate = gated.pendingActions.find((action) => action.kind === "gate_command");
          if (!gate) throw new Error("Missing gate approval");
          expect(gated).toMatchObject({
            status: "paused_approval",
            nodeStates: {
              worker: {
                status: "succeeded",
                attempt: 1,
                output: { summary: "Implemented the result" },
              },
              gate: { status: "pending", attempt: 0 },
            },
            ledger: { facts: { result: "ready" }, stepArtifacts: { worker: ["result.txt"] } },
            pendingWorkerRequests: [],
          });
          expect(gated.integration?.integratedSha).not.toBe(baseHead);
          unchangedParent();

          const approveGate = {
            threadId,
            teamId: started.teamId,
            requestId: "approve-git-gate",
            expectedRevision: gated.revision,
            command: {
              type: "approveAction" as const,
              actionId: gate.actionId,
              kind: gate.kind,
              digest: gate.digest,
            },
          };
          const approvedGate = yield* runtime.command(approveGate);
          expect(yield* runtime.command(approveGate)).toEqual(approvedGate);
          expect((yield* Queue.take(sent)).text).toContain("synthesize results");
          const verified = (yield* runtime.get({ threadId })).activeRun;
          if (!verified) throw new Error("Missing verified run");
          expect(verified.nodeStates.gate).toMatchObject({
            status: "succeeded",
            attempt: 1,
            gate: { exitCode: 0, tailPreview: "verified\n" },
          });
          unchangedParent();

          const finish = {
            threadId,
            clientRequestId: "finish-git",
            expectedRevision: verified.revision,
            operation: "finish" as const,
          };
          NodeFS.writeFileSync(NodePath.join(root, "base.txt"), "local edit\n");
          const finished = yield* runtime.mcp.apply(finish);
          expect(yield* runtime.mcp.apply(finish)).toEqual(finished);
          const dirty = yield* nextChange((event) => event.status === "paused_dirty_parent");
          expect((yield* runtime.get({ threadId })).activeRun).toMatchObject({
            pendingActions: [],
            integration: { dirtyParentFiles: ["base.txt"] },
          });
          expect(NodeFS.readFileSync(NodePath.join(root, "base.txt"), "utf8")).toBe("local edit\n");
          NodeFS.writeFileSync(NodePath.join(root, "base.txt"), "base\n");
          yield* runtime.command({
            threadId,
            teamId: started.teamId,
            requestId: "retry-after-clean",
            expectedRevision: dirty.revision,
            command: { type: "retry", target: "publish" },
          });
          yield* nextChange(
            (event) =>
              event.changes.pendingActions?.some((action) => action.kind === "publish_checkout") ??
              false,
          );
          const publishing = (yield* runtime.get({ threadId })).activeRun;
          if (!publishing) throw new Error("Missing run awaiting publish approval");
          const publish = publishing.pendingActions.find(
            (action) => action.kind === "publish_checkout",
          );
          if (!publish) throw new Error("Missing publish approval");
          expect(publishing.status).toBe("paused_approval");
          expect(publish.dirtyParentFiles).toEqual([]);
          unchangedParent();

          const approvePublish = {
            threadId,
            teamId: started.teamId,
            requestId: "approve-git-publish",
            expectedRevision: publishing.revision,
            command: {
              type: "approveAction" as const,
              actionId: publish.actionId,
              kind: publish.kind,
              digest: publish.digest,
            },
          };
          const published = yield* runtime.command(approvePublish);
          expect(yield* runtime.command(approvePublish)).toEqual(published);
          yield* nextChange((event) => event.status === "completed");
          expect(yield* Queue.take(archived)).toBe(launched.threadId);
          const state = yield* runtime.get({ threadId });
          expect(state.activeRun).toBeUndefined();
          expect(state.archivedRuns).toContainEqual(
            expect.objectContaining({
              teamId: started.teamId,
              status: "completed",
              publishOutcome: "published",
            }),
          );
          const ref = { threadId, teamId: started.teamId };
          expect((yield* runtime.get(ref)).activeRun).toMatchObject({
            status: "completed",
            publishOutcome: "published",
            integration: { publishOutcome: "published" },
          });
          const history = yield* TeamRpcHandlers.make(runtime, [])[WS_METHODS.teamHistory](ref);
          expect(history.attempts).toMatchObject([
            {
              nodeId: "worker",
              childThreadId: launched.threadId,
              attempt: 1,
              status: "succeeded",
              startedAt: waiting?.nodeStates.worker?.startedAt,
              completedAt: gated.nodeStates.worker?.completedAt,
              diffStats: { filesChanged: 1, additions: 1, deletions: 0 },
            },
            {
              nodeId: "gate",
              attempt: 1,
              status: "succeeded",
              startedAt: verified.nodeStates.gate?.startedAt,
              completedAt: verified.nodeStates.gate?.completedAt,
            },
          ]);
          expect(history.events.map((event) => event.kind)).toEqual([
            "run_started",
            "merge_started",
            "merge_completed",
            "gate_started",
            "gate_finished",
            "publish_outcome",
            "run_terminal",
          ]);
          expect(JSON.stringify(history)).not.toContain("verified");
          expect(
            yield* runtime.history({ ...ref, threadId: workerId }).pipe(Effect.flip),
          ).toMatchObject({ code: "not_found" });
          expect(git(root, "rev-parse", "HEAD")).toBe(publishing.integration?.integratedSha);
          expect(git(root, "status", "--porcelain=v1")).toBe("");
          expect(NodeFS.readFileSync(NodePath.join(root, "result.txt"), "utf8")).toBe(
            "from worker\n",
          );
          expect(yield* Queue.size(launches)).toBe(0);
          expect(yield* Queue.size(archived)).toBe(0);
        }),
      { git: true },
    ),
  );

  it.effect("continues directly on the parent exactly once after declining a proposal", () =>
    withRuntime(({ sent }) =>
      Effect.gen(function* () {
        const runtime = yield* TeamRuntime.TeamRuntime;
        const proposal = yield* runtime.mcp.propose({
          threadId,
          clientRequestId: "offer",
          goal: "Build",
          reason: "Parallel work",
          suggestedCapabilities: ["coder"],
          estimatedPhases: 1,
        });
        const decline = {
          threadId,
          proposalId: proposal.proposalId,
          decision: "decline" as const,
          requestId: "decline",
        };
        expect(yield* runtime.respond(decline)).toEqual({ status: "declined" });
        expect(yield* runtime.respond(decline)).toEqual({ status: "declined" });
        expect(yield* Queue.take(sent)).toMatchObject({
          threadId,
          projectId,
          mode: "queue",
          createdBy: "system",
          creationSource: "server",
          text: expect.stringContaining("Proceed directly in this thread without starting a team."),
        });
        expect(yield* Queue.size(sent)).toBe(0);
        expect((yield* runtime.get({ threadId })).activeRun).toBeUndefined();
      }),
    ),
  );

  it.effect(
    "persists a proposal without starting, then accepts it once and streams its events",
    () =>
      withRuntime(({ sent }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const store = yield* TeamStore.TeamStore;
          const frames = yield* Queue.unbounded<TeamFrame>();
          yield* runtime.subscribe({ threadId }).pipe(
            Stream.runForEach((frame) => Queue.offer(frames, frame)),
            Effect.forkScoped({ startImmediately: true }),
          );
          const first = yield* Queue.take(frames);
          expect(first).toMatchObject({
            type: "snapshot",
            seq: 0,
            state: { proposals: [], archivedRuns: [] },
          });
          const input = {
            threadId,
            clientRequestId: "proposal-1",
            goal: "Ship the feature",
            reason: "Independent work",
            suggestedCapabilities: ["coder", "tester"],
            estimatedPhases: 2,
          };
          const proposal = yield* runtime.mcp.propose(input);
          expect(yield* runtime.mcp.propose(input)).toEqual(proposal);
          expect((yield* runtime.get({ threadId })).activeRun).toBeUndefined();
          expect(yield* Queue.size(sent)).toBe(0);
          expect(yield* Queue.take(frames)).toMatchObject({
            type: "delta",
            event: { type: "proposal", proposal },
          });

          const accept = {
            threadId,
            proposalId: proposal.proposalId,
            decision: "accept" as const,
            requestId: "accept-1",
            grants: [{ kind: "gate_command" as const, digest: "accepted-private-grant" }],
          };
          const accepted = yield* runtime.respond(accept);
          expect(accepted).toMatchObject({ status: "accepted", teamId: expect.any(String) });
          expect(yield* runtime.respond(accept)).toEqual(accepted);
          if (!accepted.teamId) throw new Error("Accepted proposal did not start a team");
          expect((yield* store.readContext(accepted.teamId))?.grants).toEqual(accept.grants);
          expect(JSON.stringify(yield* runtime.get({ threadId }))).not.toContain(
            "accepted-private-grant",
          );
          const wake = yield* Queue.take(sent);
          expect(wake).toMatchObject({ threadId, mode: "queue" });
          expect(wake.text).toContain("Create the initial plan now.");
          const changedProposal = yield* Queue.take(frames);
          const started = yield* Queue.take(frames);
          expect(changedProposal).toMatchObject({
            type: "delta",
            event: { type: "proposal", proposal: { status: "accepted", teamId: accepted.teamId } },
          });
          expect(started).toMatchObject({
            type: "delta",
            event: {
              type: "started",
              snapshot: {
                teamId: accepted.teamId,
                status: "planning",
                ledger: { goal: input.goal },
              },
            },
          });
          expect(
            (yield* store.listEventsAfterSeq({ threadId, afterSeq: 0 })).map((event) => event.type),
          ).toEqual(["proposal", "proposal", "started"]);
          expect(yield* Queue.size(sent)).toBe(0);
          const replay = yield* runtime
            .subscribe({ threadId, afterSeq: 1 })
            .pipe(Stream.take(2), Stream.runCollect);
          expect(Array.from(replay)).toEqual([changedProposal, started]);
          const reset = yield* runtime
            .subscribe({ threadId, afterSeq: 99 })
            .pipe(Stream.take(1), Stream.runCollect);
          expect(Array.from(reset)).toMatchObject([{ type: "reset", seq: 3 }]);
        }),
      ),
  );

  it.effect.each(["completed", "failed", "interrupted"] as const)(
    "releases scheduling after a %s change turn without an amendment",
    (status) =>
      withRuntime(({ root, sent, turns }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const store = yield* TeamStore.TeamStore;
          const created = yield* store.createRun({
            snapshot: {
              ...snapshot("running"),
              dag: {
                phases: [
                  {
                    id: "verify",
                    title: "Verify",
                    nodes: [
                      {
                        id: "gate",
                        kind: "gate",
                        title: "Check",
                        dependsOn: [],
                        command: { executable: "node", args: ["--version"], cwd: "integration" },
                      },
                    ],
                  },
                ],
              },
              nodeStates: { gate: nodeState("pending") },
            },
            runtime: context(root),
            requestId: "seed",
          });
          const effects = yield* Queue.unbounded<Extract<TeamEvent, { type: "changed" }>>();
          yield* runtime.subscribe({ threadId }).pipe(
            Stream.runForEach((frame) =>
              frame.type === "delta" && frame.event.type === "changed"
                ? Queue.offer(effects, frame.event)
                : Effect.void,
            ),
            Effect.forkScoped({ startImmediately: true }),
          );
          const update = (intent: "auto" | "update") =>
            runtime.command({
              threadId,
              teamId,
              expectedRevision: created.revision,
              requestId: intent,
              command: { type: "change", intent, text: "Keep the current checks" },
            });
          const first = yield* update("update");
          const earlier = yield* Queue.take(sent);
          const second = yield* update("auto");
          const latest = yield* Queue.take(sent);
          expect(second.seq).toBeGreaterThan(first.seq);
          const changeAfter = (seq: number) =>
            Stream.fromQueue(effects).pipe(
              Stream.filter((event) => event.seq > seq),
              Stream.runHead,
            );
          yield* changeAfter(second.seq);
          expect(yield* store.readContext(teamId)).toMatchObject({
            pendingChangeTurn: { runId: latest.runId, count: 2 },
          });
          turns.set(earlier.runId, { ...turns.get(earlier.runId)!, status: "completed" });
          yield* TestClock.adjust("1 second");
          expect((yield* runtime.get({ threadId })).activeRun?.pendingActions).toEqual([]);
          expect((yield* store.readContext(teamId))?.pendingChanges).toHaveLength(2);
          turns.set(latest.runId, { ...turns.get(latest.runId)!, status });
          yield* TestClock.adjust("1 second");
          if (status !== "completed") {
            const paused = yield* Queue.take(effects);
            expect(paused.status).toBe("paused");
            yield* runtime.command({
              threadId,
              teamId,
              expectedRevision: paused.revision,
              requestId: "resume",
              command: { type: "resume" },
            });
          }
          const approval = yield* Stream.fromQueue(effects).pipe(
            Stream.filter((event) => event.status === "paused_approval"),
            Stream.runHead,
          );
          expect(approval).toMatchObject({
            _tag: "Some",
            value: {
              changes: { pendingActions: [{ kind: "gate_command", nodeId: "gate" }] },
            },
          });
          expect((yield* store.readContext(teamId))?.pendingChanges).toEqual([]);
        }),
      ),
  );

  it.effect(
    "archives a failed attempt before retry clears the node and never publishes on cancel",
    () =>
      withRuntime(({ root }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const store = yield* TeamStore.TeamStore;
          const failed = {
            ...nodeState("running"),
            status: "failed" as const,
            completedAt: "2026-11-01T00:00:15.000Z",
            resolvedModel: worker(root, null).model,
            output: {
              status: "failed" as const,
              summary: "Dependency unavailable",
              basedOnReqVersion: 1,
            },
          };
          yield* store.createRun({
            snapshot: { ...snapshot("paused"), dag: workerDag, nodeStates: { worker: failed } },
            runtime: context(root),
            requestId: "seed",
          });
          const ref = { threadId, teamId };
          const retry = {
            ...ref,
            requestId: "retry",
            expectedRevision: 1,
            command: { type: "retry" as const, target: "node" as const, nodeId: "worker" },
          };
          const changed = yield* runtime.command(retry);
          expect(yield* runtime.command(retry)).toEqual(changed);
          const history = yield* runtime.history(ref);
          expect(history.attempts).toMatchObject([
            {
              nodeId: "worker",
              attempt: 1,
              startedAt: now,
              completedAt: failed.completedAt,
              childThreadId: workerId,
              resolvedModel: failed.resolvedModel,
              status: "failed",
              reason: failed.output.summary,
            },
          ]);
          expect(history.events.map((e) => e.kind)).toEqual([
            "run_started",
            "node_rework_triggered",
          ]);
          const current = (yield* runtime.get(ref)).activeRun!;
          expect(current.nodeStates.worker?.startedAt).toBeNull();
          yield* runtime.command({
            ...ref,
            requestId: "stop",
            expectedRevision: current.revision,
            command: { type: "cancel" },
          });
          expect((yield* runtime.get(ref)).activeRun).toMatchObject({
            status: "cancelled",
            publishOutcome: "none",
          });
          const end = yield* runtime.history(ref);
          expect(end.attempts).toEqual(history.attempts);
          expect(end.events.slice(-2)).toMatchObject([
            { kind: "publish_outcome", summary: "none" },
            { kind: "run_terminal", summary: "cancelled" },
          ]);
        }),
      ),
  );

  it.live.each(["partial", "patch_kept", "conflict"] as const)(
    "records %s when the user preserves integration instead of publishing",
    (outcome) =>
      withRuntime(
        ({ root }) =>
          Effect.gen(function* () {
            const runtime = yield* TeamRuntime.TeamRuntime;
            const store = yield* TeamStore.TeamStore;
            const baseHeadSha = git(root, "rev-parse", "HEAD");
            NodeFS.writeFileSync(NodePath.join(root, "base.txt"), "updated\n");
            git(root, "commit", "-qam", "change");
            const integratedSha = git(root, "rev-parse", "HEAD");
            const conflict = outcome === "conflict";
            const checkout = {
              canonicalRepoRoot: root,
              parentCheckoutPath: root,
              baseHeadSha,
              branch: "main",
            };
            const checkouts = [checkout];
            let worktreePath = root;
            if (outcome === "partial") {
              worktreePath = NodePath.join(NodePath.dirname(root), "integration");
              NodeFS.mkdirSync(worktreePath);
              const other = NodePath.join(NodePath.dirname(root), "other");
              git(root, "clone", "-q", root, other);
              checkouts.push({ ...checkout, canonicalRepoRoot: other, parentCheckoutPath: other });
              git(root, "clone", "-q", root, NodePath.join(worktreePath, "0-repo"));
              git(root, "clone", "-q", other, NodePath.join(worktreePath, "1-other"));
            }
            const integration = {
              worktreePath,
              ref: "refs/t3/team/test",
              baseHeadSha,
              integratedSha,
              conflictedFiles: conflict ? ["base.txt"] : [],
              dirtyParentFiles: [],
              patchArtifactId: null,
              repositories: checkouts.map((repo, index) => ({
                root: repo.parentCheckoutPath,
                baseHeadSha,
                integratedSha,
                dirtyParentFiles: [],
                published: outcome === "partial" && index === 0,
              })),
            };
            yield* store.createRun({
              snapshot: {
                ...snapshot(conflict ? "paused_conflict" : "paused_dirty_parent"),
                integration,
              },
              runtime: {
                ...context(root),
                checkouts,
                finishRequested: !conflict,
                conflict: conflict ? { index: 0, sha: integratedSha, nodeId: "worker" } : null,
              },
              requestId: "seed",
            });
            const ref = { threadId, teamId };
            yield* runtime.command({
              ...ref,
              requestId: "skip",
              expectedRevision: 1,
              command: { type: "skipPublish" },
            });
            const result = yield* runtime.get(ref);
            expect(result.activeRun).toMatchObject({
              status: "completed",
              publishOutcome: outcome,
              integration: { publishOutcome: outcome, patchArtifactId: expect.any(String) },
            });
            expect(result.archivedRuns[0]?.publishOutcome).toBe(outcome);
            expect((yield* runtime.history(ref)).events.slice(-2)).toMatchObject([
              { kind: "publish_outcome", meta: { publishOutcome: outcome } },
              { kind: "run_terminal", summary: "completed" },
            ]);
          }),
        { git: true },
      ),
  );

  it.effect("requests synthesis again after a plain-text update to a settled plan", () =>
    withRuntime(({ root, sent, turns }) =>
      Effect.gen(function* () {
        const runtime = yield* TeamRuntime.TeamRuntime;
        const store = yield* TeamStore.TeamStore;
        yield* store.createRun({
          snapshot: {
            ...snapshot("running"),
            dag: workerDag,
            nodeStates: { worker: nodeState("succeeded") },
          },
          runtime: context(root),
          requestId: "settled",
        });
        yield* runtime.recover;
        const first = yield* Queue.take(sent);
        expect(first.text).toContain("synthesize results");
        const run = (yield* runtime.get({ threadId })).activeRun;
        if (!run) throw new Error("Missing settled team");
        yield* runtime.command({
          threadId,
          teamId,
          expectedRevision: run.revision,
          requestId: "update-after-verification",
          command: { type: "change", intent: "update", text: "Keep the current checks" },
        });
        const update = yield* Queue.take(sent);
        turns.set(update.runId, { ...turns.get(update.runId)!, status: "completed" });
        yield* runtime.recover;
        const next = yield* Queue.take(sent);
        expect(next.text).toContain("synthesize results");
        expect(next.commandId).not.toBe(first.commandId);
        const verified = (yield* runtime.get({ threadId })).activeRun;
        if (!verified) throw new Error("Missing verified team");
        expect(
          yield* runtime.mcp.apply({
            threadId,
            clientRequestId: "finish-after-update",
            expectedRevision: verified.revision,
            operation: "finish",
          }),
        ).toMatchObject({ status: "merging" });
      }),
    ),
  );

  it.effect("answers questions without steering or editing, but queues requirement changes", () =>
    withRuntime(({ root, sent, prompts, notices, launches }) =>
      Effect.gen(function* () {
        const runtime = yield* TeamRuntime.TeamRuntime;
        const store = yield* TeamStore.TeamStore;
        const input = {
          threadId,
          requestId: "start",
          goal: "Build the dashboard",
          grants: [{ kind: "publish_checkout" as const, digest: "direct-private-grant" }],
        };
        const started = yield* runtime.start(input);
        expect(yield* runtime.start(input)).toEqual(started);
        const planning = yield* Queue.take(sent);
        const initialContext = yield* store.readContext(started.teamId);
        if (!initialContext) throw new Error("Missing team context");
        expect(initialContext.grants).toEqual(input.grants);
        yield* store.commit({
          threadId,
          teamId: started.teamId,
          requestId: "running-worker",
          expectedRevision: started.revision,
          changes: {
            status: "running",
            dag: workerDag,
            nodeStates: { worker: nodeState("running") },
          },
          runtime: {
            ...initialContext,
            workers: { [workerId]: worker(root, RunId.make("run:worker")) },
          },
        });
        const before = (yield* runtime.get({ threadId })).activeRun;
        if (!before) throw new Error("Missing active team");
        expect(before.nodeStates.worker?.status).toBe("running");
        const question = {
          threadId,
          teamId: started.teamId,
          requestId: "question",
          expectedRevision: before.revision,
          command: {
            type: "change" as const,
            intent: "question" as const,
            text: "What is the status?",
          },
        };
        const answerReceipt = yield* runtime.command(question);
        expect(yield* runtime.command(question)).toEqual(answerReceipt);
        expect(yield* Queue.take(prompts)).toContain("What is the status?");
        expect(yield* Queue.take(notices)).toMatchObject({
          events: [
            {
              type: "turn-item.updated",
              runId: planning.runId,
              payload: { runId: planning.runId, ordinal: 42, message: "The team is planning." },
            },
          ],
        });
        const afterQuestion = (yield* runtime.get({ threadId })).activeRun;
        expect(afterQuestion?.ledger).toEqual(before?.ledger);
        expect(afterQuestion?.dag).toEqual(before?.dag);
        expect(afterQuestion?.nodeStates).toEqual(before.nodeStates);
        expect(afterQuestion?.revision).toBe(before?.revision);
        expect(yield* Queue.size(sent)).toBe(0);
        expect(yield* Queue.size(launches)).toBe(0);

        const update = yield* runtime.command({
          ...question,
          requestId: "update",
          command: { type: "change", intent: "update", text: "Also support mobile?" },
        });
        expect(update.revision).toBe(before.revision);
        const wake = yield* Queue.take(sent);
        expect(wake).toMatchObject({ threadId, mode: "queue" });
        expect(wake.text).toContain("Also support mobile?");
        const afterUpdate = (yield* runtime.get({ threadId })).activeRun;
        expect(afterUpdate?.ledger).toEqual(before.ledger);
        expect(afterUpdate?.dag).toEqual(before.dag);
        expect(afterUpdate?.nodeStates).toEqual(before.nodeStates);
        expect(yield* Queue.size(prompts)).toBe(0);
        expect(yield* Queue.size(launches)).toBe(0);
        expect(yield* Queue.size(sent)).toBe(0);
        expect(yield* store.listPendingEffects(started.teamId)).not.toContainEqual(
          expect.objectContaining({ kind: "steer" }),
        );
        const ref = { threadId, teamId: started.teamId };
        const submitted = yield* runtime.history(ref);
        expect(submitted.events).toMatchObject([
          { kind: "run_started" },
          { kind: "user_change_submitted", reqVersion: 1, summary: "Also support mobile?" },
        ]);
        yield* TestClock.adjust("2 seconds");
        const amend = {
          threadId,
          clientRequestId: "accept-change",
          operation: "amend" as const,
          expectedRevision: update.revision,
          json: JSON.stringify({ summary: "Add mobile", constraints: { platform: "mobile" } }),
        };
        const changed = yield* runtime.mcp.apply(amend);
        expect(yield* runtime.mcp.apply(amend)).toEqual(changed);
        const history = yield* runtime.history(ref);
        expect(history.events).toMatchObject([
          ...submitted.events,
          { kind: "spec_amended", reqVersion: 2, summary: "Add mobile", seq: 3 },
        ]);
        expect(history.events[2]!.at > submitted.events[1]!.at).toBe(true);
        expect(history.events[2]!.at).toBe(
          (yield* runtime.get(ref)).activeRun?.ledger.amendments[0]?.updatedAt,
        );
      }),
    ),
  );

  it.effect(
    "cancels pending worker work and rejects late results and command retries that could revive it",
    () =>
      withRuntime(({ root, workerLookups, launches, sent }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const store = yield* TeamStore.TeamStore;
          const initial = {
            ...snapshot("running"),
            dag: workerDag,
            nodeStates: { worker: nodeState("running") },
          };
          const created = yield* store.createRun({
            snapshot: initial,
            runtime: { ...context(root), workers: { [workerId]: worker(root, null) } },
            requestId: "seed",
            effects: [
              {
                effectId: "worker-launch",
                kind: "worker",
                payload: { nodeId: "worker", attempt: 1, threadId: workerId },
              },
            ],
          });
          const cancel = {
            threadId,
            teamId,
            requestId: "cancel",
            expectedRevision: created.revision,
            command: { type: "cancel" as const },
          };
          const receipt = yield* runtime.command(cancel);
          expect(receipt.status).toBe("cancelled");
          expect(yield* runtime.command(cancel)).toEqual(receipt);
          expect(yield* Queue.take(workerLookups)).toBe(workerId);
          expect(yield* store.listPendingEffects(teamId)).not.toContainEqual(
            expect.objectContaining({ effectId: "worker-launch" }),
          );
          const late = yield* store
            .commit({
              threadId,
              teamId,
              requestId: "late-result",
              expectedRevision: receipt.revision,
              changes: {
                status: "running",
                nodeStates: { worker: { ...nodeState("running"), status: "succeeded" } },
              },
            })
            .pipe(Effect.flip);
          expect(late).toMatchObject({ reason: "invalid_state" });
          yield* runtime.recover;
          expect(yield* store.readRunDetail({ threadId, teamId })).toMatchObject({
            status: "cancelled",
            nodeStates: { worker: { status: "cancelled" } },
          });
          expect(yield* Queue.size(launches)).toBe(0);
          expect(yield* Queue.size(sent)).toBe(0);
        }),
      ),
  );

  it.effect(
    "requires the pending action's kind, identity and digest before recording an approval",
    () =>
      withRuntime(({ root }) =>
        Effect.gen(function* () {
          const runtime = yield* TeamRuntime.TeamRuntime;
          const store = yield* TeamStore.TeamStore;
          const action = {
            actionId: "approve-gate",
            kind: "gate_command" as const,
            digest: "actual-digest",
            nodeId: "gate",
            executable: "echo",
            args: ["ok"],
            cwd: "integration" as const,
          };
          const initial = {
            ...snapshot("paused_approval"),
            dag: {
              phases: [
                {
                  id: "verify",
                  title: "Verify",
                  nodes: [
                    {
                      id: "gate",
                      kind: "gate" as const,
                      title: "Gate",
                      gateId: "check",
                      dependsOn: [],
                    },
                  ],
                },
              ],
            },
            nodeStates: { gate: nodeState("blocked") },
            pendingActions: [action],
          };
          const created = yield* store.createRun({
            snapshot: initial,
            runtime: {
              ...context(root),
              grants: [{ kind: "publish_checkout", digest: "private-grant" }],
            },
            requestId: "seed",
          });
          const command = {
            threadId,
            teamId,
            expectedRevision: created.revision,
            requestId: "approve",
            command: {
              type: "approveAction" as const,
              actionId: action.actionId,
              kind: action.kind,
              digest: action.digest,
            },
          };
          for (const bad of [
            { ...command.command, actionId: "other" },
            { ...command.command, kind: "publish_checkout" as const },
            { ...command.command, digest: "stale-digest" },
          ]) {
            const error = yield* runtime
              .command({
                ...command,
                requestId: `bad-${bad.actionId}-${bad.kind}-${bad.digest}`,
                command: bad,
              })
              .pipe(Effect.flip);
            expect(error).toMatchObject({ code: "invalid_request" });
          }
          expect(
            yield* runtime
              .command({ ...command, requestId: "stale-revision", expectedRevision: 0 })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "revision_conflict", currentRevision: created.revision });
          expect((yield* store.readContext(teamId))?.grants).toEqual([
            { kind: "publish_checkout", digest: "private-grant" },
          ]);
          const approved = yield* runtime.command(command);
          expect(approved.status).toBe("running");
          expect(yield* runtime.command(command)).toEqual(approved);
          expect((yield* store.readContext(teamId))?.grants).toEqual([
            { kind: "publish_checkout", digest: "private-grant" },
            { kind: "gate_command", digest: "actual-digest" },
          ]);
          expect(
            yield* runtime
              .command({
                ...command,
                requestId: "approve-again",
                expectedRevision: approved.revision,
              })
              .pipe(Effect.flip),
          ).toMatchObject({ code: "invalid_request" });
          expect(JSON.stringify(yield* runtime.get({ threadId }))).not.toContain("private-grant");
          expect(JSON.stringify(yield* runtime.mcp.read({ threadId }))).not.toContain(
            "private-grant",
          );
          expect(
            JSON.stringify(yield* store.listEventsAfterSeq({ threadId, afterSeq: 0 })),
          ).not.toContain("private-grant");
        }),
      ),
  );

  it.effect("redacts gate output in snapshots and deltas without terminal read permission", () =>
    withRuntime(({ root }) =>
      Effect.gen(function* () {
        const runtime = yield* TeamRuntime.TeamRuntime;
        const store = yield* TeamStore.TeamStore;
        const artifacts = yield* TeamArtifacts.TeamArtifacts;
        const gate = {
          ...nodeState("blocked"),
          gate: { artifactId: "gate-log", outputBytes: 13, tailPreview: "secret-output" },
        };
        const created = yield* store.createRun({
          snapshot: { ...snapshot("paused"), nodeStates: { gate } },
          runtime: context(root),
          requestId: "seed",
        });
        yield* artifacts.write({
          teamId,
          artifactId: "gate-log",
          kind: "gates",
          text: "secret-output",
        });
        yield* artifacts.write({
          teamId,
          artifactId: "report",
          kind: "reports",
          text: "public-report",
        });
        yield* store.commit({
          threadId,
          teamId,
          expectedRevision: created.revision,
          requestId: "progress",
          changes: {
            nodeStates: {
              gate: { ...gate, gate: { ...gate.gate, tailPreview: "new-secret-output" } },
            },
          },
        });
        const limited = TeamRpcHandlers.make(runtime, []);
        const privileged = TeamRpcHandlers.make(runtime, [AuthTerminalReadScope]);
        expect(
          (yield* limited[WS_METHODS.teamGet]({ threadId })).activeRun?.nodeStates.gate?.gate
            ?.tailPreview,
        ).toBe("");
        expect(
          (yield* privileged[WS_METHODS.teamGet]({ threadId })).activeRun?.nodeStates.gate?.gate
            ?.tailPreview,
        ).toBe("new-secret-output");
        const read = { teamId, artifactId: "gate-log" };
        expect(yield* limited[WS_METHODS.teamReadArtifact](read).pipe(Effect.flip)).toMatchObject({
          code: "forbidden",
        });
        expect((yield* privileged[WS_METHODS.teamReadArtifact](read)).text).toBe("secret-output");
        expect(
          (yield* limited[WS_METHODS.teamReadArtifact]({ teamId, artifactId: "report" })).text,
        ).toBe("public-report");
        const snapshotFrames = yield* limited[WS_METHODS.teamSubscribe]({ threadId }).pipe(
          Stream.take(1),
          Stream.runCollect,
        );
        expect(JSON.stringify(Array.from(snapshotFrames))).not.toContain("secret-output");
        const deltaFrames = yield* limited[WS_METHODS.teamSubscribe]({
          threadId,
          afterSeq: 0,
        }).pipe(Stream.take(2), Stream.runCollect);
        expect(Array.from(deltaFrames).map((frame) => frame.type)).toEqual(["delta", "delta"]);
        expect(JSON.stringify(Array.from(deltaFrames))).not.toContain("secret-output");
        const unredacted = yield* privileged[WS_METHODS.teamSubscribe]({
          threadId,
          afterSeq: 0,
        }).pipe(Stream.take(2), Stream.runCollect);
        expect(JSON.stringify(Array.from(unredacted))).toContain("secret-output");
      }),
    ),
  );
});
