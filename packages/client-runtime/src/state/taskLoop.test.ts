import { describe, expect, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  CommandId,
  MessageId,
  EnvironmentId,
  ProjectId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { ServerConfigStreamEvent, type ServerConfig } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS, ServerSettings } from "@t3tools/contracts/settings";
import type {
  TaskLoopEvent,
  TaskLoopProjectRecipe,
  TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as Socket from "effect/socket/Socket";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcSession from "../rpc/session.ts";
import { createTaskLoopAtoms } from "./taskLoop.ts";
import {
  taskLoopPreview,
  taskLoopReview,
  taskLoopReviewers,
  taskLoopReviewProgress,
} from "./taskLoopPresentation.ts";

const activeEnvironment = EnvironmentId.make("task-loop-active");
const legacyEnvironment = EnvironmentId.make("task-loop-legacy");
const projectId = ProjectId.make("project");
const sourceThread = ThreadId.make("source");
const executionThread = ThreadId.make("execution");
const config: TaskLoopRun["config"] = {
  developerPresetId: null,
  reviewerPresetId: null,
  reviewMode: "auto",
  deliveryTarget: "local_commit",
  useWorktree: true,
};

function run({ id, ...overrides }: Partial<TaskLoopRun> & Pick<TaskLoopRun, "id">): TaskLoopRun {
  return {
    id,
    revision: 1,
    projectId,
    sourceThreadId: sourceThread,
    throughMessageId: null,
    executionThreadId: null,
    commandId: null,
    messageId: null,
    phase: "awaiting_card",
    statusReason: { code: "card_ready" },
    badge: { color: "amber", needsAttention: true, round: 1, maxRounds: 3 },
    config,
    developerSelection: null,
    reviewerSelection: null,
    runtimeMode: "full-access",
    card: null,
    questions: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
    ...overrides,
  };
}

const serverConfig = (capabilities: Record<string, boolean>) =>
  ({ environment: { capabilities } }) as unknown as ServerConfig;

const encodeServerSettingsJson = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
const decodeServerConfigEvent = Schema.decodeEffect(Schema.fromJsonString(ServerConfigStreamEvent));

const legacyHandshakeWire = () => ({
  version: 1,
  type: "snapshot",
  config: {
    environment: {
      environmentId: legacyEnvironment,
      label: "Legacy",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "0.1.0",
      capabilities: { repositoryIdentity: false },
    },
    auth: {
      policy: "loopback-browser",
      bootstrapMethods: [],
      sessionMethods: ["browser-session-cookie"],
      sessionCookieName: "t3_session",
    },
    cwd: "/repo",
    keybindingsConfigPath: "/repo/keybindings.json",
    keybindings: [],
    issues: [],
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/repo/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: encodeServerSettingsJson(DEFAULT_SERVER_SETTINGS),
  },
});

type SocketListener = (event: {
  readonly type: string;
  readonly data?: unknown;
  readonly code?: number;
}) => void;

class LegacyHandshakeSocket {
  readyState = 0;
  readonly requests: string[] = [];
  private readonly listeners = new Map<string, Set<SocketListener>>();

  constructor() {
    queueMicrotask(() => {
      this.readyState = 1;
      this.emit({ type: "open" });
    });
  }

  addEventListener(type: string, listener: SocketListener) {
    const listeners = this.listeners.get(type) ?? new Set<SocketListener>();
    listeners.add(listener);
    this.listeners.set(type, listeners);
  }

  removeEventListener(type: string, listener: SocketListener) {
    this.listeners.get(type)?.delete(listener);
  }

  send(data: string) {
    const message = JSON.parse(data) as { _tag: string; id: string; tag: string };
    if (message._tag !== "Request") return;
    this.requests.push(message.tag);
    if (message.tag === WS_METHODS.subscribeServerConfig) {
      queueMicrotask(() =>
        this.emit({
          type: "message",
          data: JSON.stringify({
            _tag: "Chunk",
            requestId: message.id,
            values: [legacyHandshakeWire()],
          }),
        }),
      );
    }
    if (message.tag === WS_METHODS.serverProbe) {
      queueMicrotask(() =>
        this.emit({
          type: "message",
          data: JSON.stringify({
            _tag: "Exit",
            requestId: message.id,
            exit: { _tag: "Success", value: {} },
          }),
        }),
      );
    }
  }

  close() {
    this.readyState = 3;
    this.emit({ type: "close", code: 1000 });
  }

  private emit(event: { readonly type: string; readonly data?: unknown; readonly code?: number }) {
    for (const listener of this.listeners.get(event.type) ?? []) listener(event);
  }
}

describe("task-loop environment atoms", () => {
  it.effect("completes an old-server RPC handshake without subscribing to task loops", () =>
    Effect.gen(function* () {
      const sockets: LegacyHandshakeSocket[] = [];
      const factory = yield* RpcSession.make({}).pipe(
        Effect.provideService(Socket.WebSocketConstructor, () => {
          const socket = new LegacyHandshakeSocket();
          sockets.push(socket);
          return socket as unknown as globalThis.WebSocket;
        }),
      );
      const target = new PrimaryConnectionTarget({
        environmentId: legacyEnvironment,
        label: "Legacy",
        httpBaseUrl: "https://legacy.example.test",
        wsBaseUrl: "wss://legacy.example.test",
      });
      const session = yield* factory.connect({
        environmentId: legacyEnvironment,
        label: target.label,
        httpBaseUrl: target.httpBaseUrl,
        socketUrl: "wss://legacy.example.test/ws",
        httpAuthorization: null,
        target,
      });
      const received = yield* session.initialConfig;
      expect(received.environment.capabilities.taskLoopV1).toBeUndefined();
      const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        state: yield* SubscriptionRef.make<SupervisorConnectionState>({
          ...AVAILABLE_CONNECTION_STATE,
          desired: true,
          network: "online",
          phase: "connected",
          attempt: 1,
          generation: 1,
        }),
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
        connect: Effect.void,
        disconnect: Effect.void,
        retryNow: Effect.void,
      } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        _environmentId,
        stream,
      ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      );
      const configValue = Atom.make<ServerConfig | null>(received);
      const atoms = createTaskLoopAtoms(runtime, () => configValue);
      const registry = AtomRegistry.make();
      const unmount = registry.mount(atoms.taskLoopRunsAtom(legacyEnvironment));
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmount();
          registry.dispose();
        }),
      );
      expect(registry.get(atoms.taskLoopAvailableAtom(legacyEnvironment))).toBe(false);
      expect(registry.get(atoms.taskLoopRunsAtom(legacyEnvironment))).toEqual([]);
      yield* session.probe;
      expect(sockets).toHaveLength(1);
      expect(sockets[0]?.requests).toEqual([
        WS_METHODS.subscribeServerConfig,
        WS_METHODS.serverProbe,
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("projects snapshots and batched updates once per run, scoped to the environment", () =>
    Effect.gen(function* () {
      // This is the config snapshot an old server sends during the RPC handshake, through the
      // same JSON codec as the wire. The server predates the taskLoopV1 capability.
      const legacyHandshake = yield* decodeServerConfigEvent(JSON.stringify(legacyHandshakeWire()));
      expect(legacyHandshake.type).toBe("snapshot");
      if (legacyHandshake.type !== "snapshot") return yield* Effect.die("missing config snapshot");
      expect(legacyHandshake.config.environment.capabilities.taskLoopV1).toBeUndefined();

      const activeEvents = yield* Queue.unbounded<TaskLoopEvent>();
      const legacyEvents = yield* Queue.unbounded<TaskLoopEvent>();
      const started = yield* Queue.unbounded<EnvironmentId>();
      const calls: EnvironmentId[] = [];

      const makeSupervisor = Effect.fnUntraced(function* (
        environmentId: EnvironmentId,
        events: Queue.Queue<TaskLoopEvent>,
      ) {
        const session = {
          client: {
            [WS_METHODS.taskLoopSubscribe]: () =>
              Stream.fromEffect(
                Effect.sync(() => calls.push(environmentId)).pipe(
                  Effect.andThen(Queue.offer(started, environmentId)),
                ),
              ).pipe(Stream.drain, Stream.concat(Stream.fromQueue(events))),
          },
        } as unknown as RpcSession.RpcSession;
        return EnvironmentSupervisor.EnvironmentSupervisor.of({
          target: new PrimaryConnectionTarget({
            environmentId,
            label: environmentId,
            httpBaseUrl: "https://task-loop.example.test",
            wsBaseUrl: "wss://task-loop.example.test",
          }),
          state: yield* SubscriptionRef.make<SupervisorConnectionState>({
            ...AVAILABLE_CONNECTION_STATE,
            desired: true,
            network: "online",
            phase: "connected",
            attempt: 1,
            generation: 1,
          }),
          session: yield* SubscriptionRef.make(Option.some(session)),
          prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
          connect: Effect.void,
          disconnect: Effect.void,
          retryNow: Effect.void,
        } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
      });

      const activeSupervisor = yield* makeSupervisor(activeEnvironment, activeEvents);
      const legacySupervisor = yield* makeSupervisor(legacyEnvironment, legacyEvents);
      const supervisorFor = (environmentId: EnvironmentId) =>
        environmentId === activeEnvironment ? activeSupervisor : legacySupervisor;
      const runInEnvironment: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
        environmentId,
        effect,
      ) =>
        Effect.provideService(
          effect,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisorFor(environmentId),
        );
      const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
        environmentId,
        stream,
      ) =>
        Stream.provideService(
          stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisorFor(environmentId),
        );
      const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
        run: runInEnvironment,
        followStream,
      } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
      const runtime = Atom.runtime(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      );
      const configValueAtom = Atom.family((environmentId: EnvironmentId) =>
        Atom.make<ServerConfig | null>(
          environmentId === activeEnvironment
            ? serverConfig({ taskLoopV1: true })
            : legacyHandshake.config,
        ),
      );
      const atoms = createTaskLoopAtoms(runtime, configValueAtom);
      const registry = AtomRegistry.make();
      const activeRuns = atoms.taskLoopRunsAtom(activeEnvironment);
      const legacyRuns = atoms.taskLoopRunsAtom(legacyEnvironment);
      const snapshotApplied = yield* Deferred.make<void>();
      const updatesApplied = yield* Deferred.make<void>();
      const replacementApplied = yield* Deferred.make<void>();
      const legacyApplied = yield* Deferred.make<void>();
      const failedHistoryApplied = yield* Deferred.make<void>();
      const successfulRetryApplied = yield* Deferred.make<void>();
      const reusedExecutionApplied = yield* Deferred.make<void>();
      const stages = yield* Queue.unbounded<TaskLoopRun>();
      const unsubActive = registry.subscribe(
        activeRuns,
        (runs) => {
          if (runs[0]?.id === "delivery") Queue.offerUnsafe(stages, runs[0]);
          if (runs.some((entry) => entry.id === "a" && entry.revision === 1)) {
            Deferred.doneUnsafe(snapshotApplied, Exit.void);
          }
          if (runs.some((entry) => entry.id === "c")) {
            Deferred.doneUnsafe(updatesApplied, Exit.void);
          }
          if (runs.length === 1 && runs[0]?.id === "c") {
            Deferred.doneUnsafe(replacementApplied, Exit.void);
          }
          if (runs.some((entry) => entry.id === "historical-failure")) {
            Deferred.doneUnsafe(failedHistoryApplied, Exit.void);
          }
          if (runs.some((entry) => entry.id === "successful-retry")) {
            Deferred.doneUnsafe(successfulRetryApplied, Exit.void);
          }
          if (runs.some((entry) => entry.id === "reused-execution-source")) {
            Deferred.doneUnsafe(reusedExecutionApplied, Exit.void);
          }
        },
        { immediate: true },
      );
      const unsubLegacy = registry.subscribe(
        legacyRuns,
        (runs) => {
          if (runs.some((entry) => entry.id === "legacy")) {
            Deferred.doneUnsafe(legacyApplied, Exit.void);
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unsubActive();
          unsubLegacy();
          registry.dispose();
        }),
      );

      expect(registry.get(atoms.taskLoopAvailableAtom(activeEnvironment))).toBe(true);
      expect(registry.get(atoms.taskLoopAvailableAtom(legacyEnvironment))).toBe(false);
      expect(registry.get(legacyRuns)).toEqual([]);
      registry.set(configValueAtom(legacyEnvironment), serverConfig({ taskLoopV1: false }));
      expect(registry.get(atoms.taskLoopAvailableAtom(legacyEnvironment))).toBe(false);
      registry.set(configValueAtom(legacyEnvironment), null);
      expect(registry.get(atoms.taskLoopAvailableAtom(legacyEnvironment))).toBe(false);
      registry.set(configValueAtom(legacyEnvironment), legacyHandshake.config);
      expect(
        registry.get(
          atoms.taskLoopByThreadAtom({ environmentId: legacyEnvironment, threadId: sourceThread }),
        ),
      ).toBeNull();
      expect(yield* Queue.take(started)).toBe(activeEnvironment);

      const children = ["one", "two"].map((id) => ThreadId.make("child-" + id));
      const reviewThread = ThreadId.make("review-thread");
      const a = run({
        id: "a",
        executionThreadId: executionThread,
        reviewPanel: [
          {
            stage: "review",
            selection: { instanceId: ProviderInstanceId.make("reviewer"), model: "review-model" },
            status: "running",
            threadId: reviewThread,
          },
          {
            stage: "review",
            selection: { instanceId: ProviderInstanceId.make("developer"), model: "developer" },
            status: "skipped",
          },
        ],
        subtaskRuns: children.map((id) => ({
          id,
          title: id,
          fileScopes: [id],
          developerPresetId: null,
          developerSelection: { instanceId: ProviderInstanceId.make("codex"), model: "developer" },
          runtimeMode: "full-access",
          executionThreadId: id,
          branch: id,
          worktreePath: null,
          commandId: CommandId.make("command-" + id),
          messageId: MessageId.make("message-" + id),
          status: "running",
          changedPaths: [],
        })),
      });
      const b = run({
        id: "b",
        sourceThreadId: ThreadId.make("source-b"),
        badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 3 },
      });
      const recipe: TaskLoopProjectRecipe = { projectId, config, updatedAt: a.updatedAt };
      yield* Queue.offer(activeEvents, {
        type: "snapshot",
        runs: [a, b],
        projectRecipes: [recipe],
      });
      yield* Deferred.await(snapshotApplied);
      expect(calls).toEqual([activeEnvironment]);
      expect(
        registry.get(
          atoms.taskLoopByThreadAtom({ environmentId: activeEnvironment, threadId: sourceThread }),
        ),
      ).toEqual(a);
      expect(
        registry.get(
          atoms.taskLoopByThreadAtom({
            environmentId: activeEnvironment,
            threadId: executionThread,
          }),
        ),
      ).toEqual(a);
      expect(registry.get(atoms.taskLoopExecutionThreadIdsAtom(activeEnvironment))).toEqual(
        new Set([executionThread, ...children, reviewThread]),
      );
      expect(registry.get(atoms.taskLoopProjectRecipesAtom(activeEnvironment))).toEqual([recipe]);

      const changedA = run({ ...a, revision: 2, badge: { ...a.badge, needsAttention: false } });
      const c = run({ id: "c", sourceThreadId: ThreadId.make("source-c") });
      const changedRecipe = {
        ...recipe,
        config: { ...recipe.config, reviewMode: "manual" as const },
      };
      // A chunk may contain several upserts and a stale replay. Apply all of the new data
      // without letting the old revision restore an attention badge or recipe.
      yield* Queue.offerAll(activeEvents, [
        { type: "upsert", run: changedA, projectRecipe: changedRecipe },
        { type: "upsert", run: a, projectRecipe: recipe },
        { type: "upsert", run: c },
      ]);
      yield* Deferred.await(updatesApplied);
      expect(
        registry
          .get(activeRuns)
          .map((entry) => entry.id)
          .sort(),
      ).toEqual(["a", "b", "c"]);
      expect(
        registry.get(
          atoms.taskLoopByThreadAtom({
            environmentId: activeEnvironment,
            threadId: executionThread,
          }),
        ),
      ).toEqual(changedA);
      expect(registry.get(atoms.taskLoopProjectRecipesAtom(activeEnvironment))).toEqual([
        changedRecipe,
      ]);

      yield* Queue.offer(activeEvents, { type: "snapshot", runs: [c], projectRecipes: [] });
      yield* Deferred.await(replacementApplied);
      expect(
        registry.get(
          atoms.taskLoopByThreadAtom({ environmentId: activeEnvironment, threadId: sourceThread }),
        ),
      ).toBeNull();
      expect(registry.get(atoms.taskLoopExecutionThreadIdsAtom(activeEnvironment))).toEqual(
        new Set(),
      );
      expect(registry.get(atoms.taskLoopProjectRecipesAtom(activeEnvironment))).toEqual([]);

      // An older host has no capability and receives no unknown taskLoop RPCs. A later capable
      // config starts its own feed without disturbing another environment's state.
      registry.set(configValueAtom(legacyEnvironment), serverConfig({ taskLoopV1: true }));
      expect(yield* Queue.take(started)).toBe(legacyEnvironment);
      const legacy = run({ id: "legacy" });
      yield* Queue.offer(legacyEvents, { type: "snapshot", runs: [legacy], projectRecipes: [] });
      yield* Deferred.await(legacyApplied);
      expect(registry.get(atoms.taskLoopAvailableAtom(legacyEnvironment))).toBe(true);
      expect(registry.get(legacyRuns)).toEqual([legacy]);
      expect(registry.get(activeRuns)).toEqual([c]);

      const historicalFailure = run({
        id: "historical-failure",
        executionThreadId: executionThread,
        phase: "failed",
        statusReason: { code: "dispatch_failed" },
      });
      yield* Queue.offer(activeEvents, {
        type: "snapshot",
        runs: [historicalFailure],
        projectRecipes: [],
      });
      yield* Deferred.await(failedHistoryApplied);
      expect(registry.get(atoms.taskLoopExecutionThreadIdsAtom(activeEnvironment))).toEqual(
        new Set([executionThread]),
      );

      const otherExecutionThread = ThreadId.make("execution-2");
      const successfulRetry = run({
        id: "successful-retry",
        executionThreadId: otherExecutionThread,
        phase: "completed",
        statusReason: { code: "development_completed" },
        badge: { color: "green", needsAttention: false, round: 1, maxRounds: 3 },
        createdAt: "2026-11-02T00:00:00.000Z",
        updatedAt: "2026-11-02T00:00:00.000Z",
      });
      yield* Queue.offer(activeEvents, { type: "upsert", run: successfulRetry });
      yield* Deferred.await(successfulRetryApplied);
      expect(registry.get(activeRuns)).toEqual([successfulRetry, historicalFailure]);
      expect(registry.get(atoms.taskLoopExecutionThreadIdsAtom(activeEnvironment))).toEqual(
        new Set([executionThread, otherExecutionThread]),
      );

      const reusedExecutionSource = run({
        id: "reused-execution-source",
        sourceThreadId: executionThread,
      });
      yield* Queue.offer(activeEvents, { type: "upsert", run: reusedExecutionSource });
      yield* Deferred.await(reusedExecutionApplied);
      expect(registry.get(atoms.taskLoopExecutionThreadIdsAtom(activeEnvironment))).toEqual(
        new Set([otherExecutionThread]),
      );
      expect(
        registry.get(
          atoms.taskLoopByThreadAtom({
            environmentId: activeEnvironment,
            threadId: executionThread,
          }),
        ),
      ).toEqual(reusedExecutionSource);
      let revision = 0;
      for (const [phase, code, color] of [
        ["checking", "checking", "violet"],
        ["reviewing", "reviewing", "blue"],
        ["awaiting_decision", "manual_review", "amber"],
        ["delivering", "delivering", "blue"],
        ["completed", "delivered_local", "green"],
      ] as const) {
        const step = run({
          id: "delivery",
          revision: ++revision,
          executionThreadId: otherExecutionThread,
          phase,
          statusReason: { code },
          badge: { round: 2, maxRounds: 2, color, needsAttention: color === "amber" },
          autoFixCounts: { review: 1, check: 0, total: 1 },
          findings: [],
          protectionViolations: [],
          localChecks: [],
        });
        yield* Queue.offer(activeEvents, { type: "snapshot", runs: [step], projectRecipes: [] });
        expect(yield* Queue.take(stages)).toEqual(step);
        for (const threadId of [sourceThread, otherExecutionThread])
          expect(
            registry.get(
              atoms.taskLoopByThreadAtom({ environmentId: activeEnvironment, threadId }),
            ),
          ).toEqual(step);
      }
    }),
  );
});

describe("task-loop presentation across rounds", () => {
  const reviewer = { instanceId: ProviderInstanceId.make("reviewer"), model: "review-model" };
  const snapshot = {
    id: "round-one",
    round: 1,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    treeOid: "c".repeat(40),
    diffDigest: "d".repeat(64),
    changedPaths: ["src/feature.ts"],
    truncated: false,
    createdAt: "2026-11-01T00:00:00.000Z",
  };
  const check = {
    id: "check-one",
    name: "previous checks",
    command: "test",
    snapshotId: snapshot.id,
    round: 1,
    exitCode: 0,
    timedOut: false,
    passed: true,
    durationMs: 1,
    outputTail: "passed",
  };
  const finding: NonNullable<TaskLoopRun["findings"]>[number] = {
    id: "previous-finding",
    kind: "defect",
    severity: "high",
    path: "src/feature.ts",
    side: "new",
    line: 1,
    title: "Previous defect",
    reason: "The previous candidate was incorrect.",
    impact: "The previous candidate could break a task.",
    round: 1,
    snapshotId: snapshot.id,
    cardRevision: 1,
    reviewerSelection: reviewer,
    disposition: "open",
  };
  const retry = run({
    id: "retry",
    phase: "developing",
    statusReason: { code: "running" },
    badge: { color: "blue", needsAttention: false, round: 2, maxRounds: 3 },
    latestSnapshot: snapshot,
    localChecks: [check],
    findings: [finding],
    reviewerSelection: reviewer,
    reviewPanel: [{ stage: "review", selection: reviewer, status: "succeeded" }],
  });

  it("keeps old checks and findings in history and hides old reviewer results during a retry", () => {
    for (const current of [
      retry,
      { ...retry, phase: "checking" as const, statusReason: { code: "checking" as const } },
    ]) {
      const review = taskLoopReview(current);
      expect(review.checks).toEqual([]);
      expect(review.checksPassed).toBe(false);
      expect(review.blockers).toEqual([]);
      expect(review.historyChecks).toEqual([check]);
      expect(review.history).toEqual([finding]);
      expect(taskLoopReviewProgress(current, [])).toEqual([
        { selection: reviewer, name: reviewer.model, status: null, count: 0 },
      ]);
    }

    // A fresh snapshot does not make the previous round's unversioned panel current.
    const checkingNewSnapshot: TaskLoopRun = {
      ...retry,
      phase: "checking",
      statusReason: { code: "checking" },
      latestSnapshot: { ...snapshot, id: "round-two", round: 2 },
    };
    expect(taskLoopReview(checkingNewSnapshot).checks).toEqual([]);
    expect(taskLoopReview(checkingNewSnapshot).blockers).toEqual([]);
    expect(taskLoopReviewProgress(checkingNewSnapshot, [])).toEqual([
      { selection: reviewer, name: reviewer.model, status: null, count: 0 },
    ]);
  });

  it("does not count skipped or running reviewers as successful", () => {
    const skipped = { instanceId: ProviderInstanceId.make("developer"), model: "developer-model" };
    const running = { instanceId: ProviderInstanceId.make("another"), model: "other-model" };
    const current = run({
      ...retry,
      phase: "reviewing",
      statusReason: { code: "reviewing" },
      badge: { ...retry.badge, round: 1 },
      reviewerSelections: [reviewer, skipped, running],
      reviewPanel: [
        { stage: "review", selection: reviewer, status: "succeeded" },
        { stage: "review", selection: skipped, status: "skipped", skipReason: "same_as_developer" },
        {
          stage: "review",
          selection: running,
          status: "running",
          threadId: ThreadId.make("review"),
        },
      ],
    });
    const result = taskLoopReviewers(current, [], "review");
    expect(result.successful).toBe(reviewer.model);
    expect(result.entries.map(({ status }) => status)).toEqual(["succeeded", "skipped", "running"]);
    expect(taskLoopReviewProgress(current, []).map(({ status }) => status)).toEqual([
      "succeeded",
      "skipped",
      "running",
    ]);
    expect(
      taskLoopReviewers(
        { ...current, reviewPanel: [{ stage: "review", selection: skipped, status: "skipped" }] },
        [],
        "review",
      ).successful,
    ).toBe("");
  });

  it("omits previews made empty by secret scrubbing", () => {
    expect(taskLoopPreview("token: a-very-secret-value")).toBeNull();
    expect(taskLoopPreview("  token: a-very-secret-value")).toBeNull();
    expect(taskLoopPreview("... token: a-very-secret-value")).toBeNull();
    expect(taskLoopPreview(" … ， … ")).toBeNull();
    expect(taskLoopPreview("   ")).toBeNull();
    expect(taskLoopPreview("Editing src/feature.ts")).toBe("Editing src/feature.ts");
  });
});
