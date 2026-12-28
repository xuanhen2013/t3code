import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  ProviderTurnId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ScheduledTask } from "@t3tools/contracts/scheduledTask";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as Tracer from "effect/Tracer";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ScheduledTaskService from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TaskLoopStore from "../taskLoop/TaskLoopStore.ts";
import * as EventSink from "./EventSink.ts";
import type { IdleCompactionRecords } from "./IdleCompaction.ts";
import * as IdleCompactionService from "./IdleCompactionService.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

const NOW_MS = Date.parse("2026-10-19T12:00:00.000Z");
const MINUTE_MS = 60_000;
const at = (offset = 0) => DateTime.makeUnsafe(NOW_MS + offset);
const threadId = ThreadId.make("idle-thread");
const runId = RunId.make("run-1");
const instanceId = ProviderInstanceId.make("claudeAgent");
const providerThreadId = ProviderThreadId.make("provider-thread");
const modelSelection = { instanceId, model: "claude-opus-5-5" };

function scheduledTaskLookupLayer(tasks: ReadonlyMap<ScheduledTaskId, ScheduledTask>) {
  const unsupported = () => Effect.die("Unexpected ScheduledTaskService call in IdleCompaction");
  return Layer.succeed(
    ScheduledTaskService.ScheduledTaskService,
    ScheduledTaskService.ScheduledTaskService.of({
      list: () => Effect.succeed({ tasks: [...tasks.values()] }),
      find: (id) => Effect.succeed(tasks.get(id) ?? null),
      findSettled: (id) => Effect.succeed(tasks.get(id) ?? null),
      subscribeList: () => Stream.empty,
      upsert: unsupported,
      setEnabled: unsupported,
      delete: unsupported,
      deleteForThread: unsupported,
      moveThreadTasks: unsupported,
      runNow: unsupported,
      rotateWebhookToken: unsupported,
      listWebhookDeliveries: unsupported,
      getWebhookDelivery: unsupported,
      triggerWebhook: unsupported,
    }),
  );
}

function records(
  usage: { readonly usedTokens?: number; readonly cacheExpiresInMs?: number } = {},
): { -readonly [Key in keyof IdleCompactionRecords]: IdleCompactionRecords[Key] } {
  const messageId = MessageId.make("message-1");
  const nodeId = NodeId.make("root-node");
  return {
    thread: {
      id: threadId,
      projectId: ProjectId.make("project"),
      title: "Idle thread",
      createdBy: "user",
      creationSource: "web",
      providerInstanceId: instanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: providerThreadId,
      lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
      forkedFrom: null,
      createdAt: at(-MINUTE_MS),
      updatedAt: at(),
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: at(),
      deletedAt: null,
    },
    runs: [
      {
        id: runId,
        threadId,
        ordinal: 1,
        providerInstanceId: instanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: null,
        status: "completed",
        requestedAt: at(-MINUTE_MS),
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        checkpointId: null,
        contextHandoffId: null,
      },
    ],
    messages: [
      {
        id: messageId,
        threadId,
        runId,
        nodeId,
        role: "user",
        text: "Explain this code",
        attachments: [],
        streaming: false,
        createdBy: "user",
        creationSource: "web",
        createdAt: at(-MINUTE_MS),
        updatedAt: at(-MINUTE_MS),
      },
    ],
    providerThreads: [
      {
        id: providerThreadId,
        driver: ProviderDriverKind.make("claudeAgent"),
        providerInstanceId: instanceId,
        providerSessionId: null,
        appThreadId: threadId,
        ownerNodeId: nodeId,
        nativeThreadRef: null,
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: 1,
        lastRunOrdinal: 1,
        handoffIds: [],
        forkedFrom: null,
        pendingBackgroundTasks: [],
        createdAt: at(-MINUTE_MS),
        updatedAt: at(),
      },
    ],
    providerTurns: [
      {
        id: ProviderTurnId.make("provider-turn-1"),
        providerThreadId,
        nodeId,
        runAttemptId: null,
        nativeTurnRef: null,
        ordinal: 1,
        status: "completed",
        startedAt: at(-MINUTE_MS),
        completedAt: at(),
        tokenUsage: {
          usedTokens: usage.usedTokens ?? 250_000,
          ...(usage.cacheExpiresInMs === undefined
            ? {}
            : { promptCacheExpiresAt: DateTime.formatIso(at(usage.cacheExpiresInMs)) }),
          updatedAt: DateTime.formatIso(at()),
        },
      },
    ],
    runtimeRequests: [],
    turnItems: [],
    contextTransfers: [],
  };
}

function seedEventsFromRecords(
  data: IdleCompactionRecords,
  prefix: string,
): Array<OrchestrationV2DomainEvent> {
  const occurredAt = at();
  return [
    {
      id: EventId.make(`${prefix}:thread`),
      type: "thread.created",
      threadId: data.thread.id,
      occurredAt,
      payload: data.thread,
    },
    ...data.providerThreads.map((providerThread, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:provider-thread:${index}`),
      type: "provider-thread.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: providerThread,
    })),
    ...data.messages.map((message, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:message:${index}`),
      type: "message.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: message,
    })),
    ...data.runs.map((run, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:run:${index}`),
      type: "run.created",
      threadId: data.thread.id,
      runId: run.id,
      occurredAt,
      payload: run,
    })),
    ...data.providerTurns.map((turn, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:turn:${index}`),
      type: "provider-turn.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: turn,
    })),
    ...data.turnItems.map((item, index): OrchestrationV2DomainEvent => ({
      id: EventId.make(`${prefix}:item:${index}`),
      type: "turn-item.updated",
      threadId: data.thread.id,
      occurredAt,
      payload: item,
    })),
  ];
}

describe("IdleCompactionService task loop protection", () => {
  it.effect.each(["source", "execution", "ordinary", "becomes-protected"] as const)(
    "compacts only an unprotected %s thread",
    (kind) =>
      Effect.gen(function* () {
        yield* TestClock.setTime(NOW_MS);
        const events = yield* Queue.unbounded<OrchestrationV2DomainEvent>();
        const finished = yield* Deferred.make<void>();
        const historyRead = yield* Deferred.make<void>();
        const tracer = Tracer.make({
          span(options) {
            const span = new Tracer.NativeSpan(options);
            const end = span.end.bind(span);
            span.end = (...args) => {
              end(...args);
              if (span.name === "IdleCompactionService.compactWhenDue") {
                Deferred.doneUnsafe(finished, Effect.void);
              }
            };
            return span;
          },
        });
        const settings = { idleCompaction: "beforeCacheExpires" as const };
        const base = ProviderReplayHarness.layerWithRegistry(
          { name: "task-loop-idle-compaction" },
          ProviderAdapterRegistry.layerFromAdapters([]),
          { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false, settings },
        );
        const commands: CommandId[] = [];
        const orchestratorLayer = Layer.effect(
          Orchestrator.OrchestratorV2,
          Effect.gen(function* () {
            const orchestrator = yield* Orchestrator.OrchestratorV2;
            return Orchestrator.OrchestratorV2.of({
              ...orchestrator,
              streamReactorEvents: () => Stream.fromQueue(events),
              dispatch: (command) =>
                Effect.sync(() => {
                  commands.push(command.commandId);
                  return { sequence: 1, storedEvents: [] };
                }),
            });
          }),
        ).pipe(Layer.provide(base));
        const projectionLayer = Layer.effect(
          ProjectionStore.ProjectionStoreV2,
          Effect.gen(function* () {
            const store = yield* ProjectionStore.ProjectionStoreV2;
            return ProjectionStore.ProjectionStoreV2.of({
              ...store,
              getThreadRecords: (id, fields, options) =>
                store
                  .getThreadRecords(id, fields, options)
                  .pipe(Effect.tap(() => Deferred.succeed(historyRead, undefined))),
            });
          }),
        ).pipe(Layer.provide(base));
        const storeLayer = TaskLoopStore.layer.pipe(
          Layer.provide(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-idle-loop-" }).pipe(
              Layer.provideMerge(NodeServices.layer),
            ),
          ),
        );
        const runtime = Layer.mergeAll(
          base,
          ServerSettings.layerTest(settings),
          scheduledTaskLookupLayer(new Map()),
          orchestratorLayer,
          projectionLayer,
          storeLayer,
          NodeServices.layer,
        );
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const taskLoops = yield* TaskLoopStore.TaskLoopStore;
          const workspace = yield* fs.makeTempDirectoryScoped({
            prefix: "t3-idle-loop-workspace-",
          });
          const loop: TaskLoopRun = {
            id: "idle-loop",
            revision: 1,
            projectId: ProjectId.make("project"),
            sourceThreadId:
              kind === "source" || kind === "becomes-protected"
                ? threadId
                : ThreadId.make("loop-source"),
            throughMessageId: null,
            executionThreadId: kind === "execution" ? threadId : ThreadId.make("loop-execution"),
            commandId: null,
            messageId: null,
            phase: "developing",
            statusReason: { code: "running" },
            badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 3 },
            config: {
              developerPresetId: null,
              reviewerPresetId: null,
              reviewMode: "auto",
              deliveryTarget: "local_commit",
              useWorktree: false,
            },
            developerSelection: null,
            reviewerSelection: null,
            runtimeMode: "full-access",
            card: null,
            questions: [],
            createdAt: DateTime.formatIso(at(-MINUTE_MS)),
            updatedAt: DateTime.formatIso(at()),
          };
          if (kind !== "becomes-protected") yield* taskLoops.save(loop, 0, { workspace });
          const data = records({
            cacheExpiresInMs: (kind === "becomes-protected" ? 10 : 2) * MINUTE_MS,
          });
          const sink = yield* EventSink.EventSinkV2;
          yield* sink.write({ events: seedEventsFromRecords(data, "loop") });
          const service = yield* IdleCompactionService.make;
          yield* service.start();
          yield* Queue.offer(events, {
            id: EventId.make("loop:completed"),
            type: "run.updated",
            threadId,
            runId,
            occurredAt: at(),
            payload: data.runs[0]!,
          });
          if (kind === "becomes-protected") {
            yield* Deferred.await(historyRead);
            yield* taskLoops.save(loop, 0, { workspace });
            yield* TestClock.adjust(9 * MINUTE_MS);
          }
          yield* Deferred.await(finished);
          expect(commands).toHaveLength(kind === "ordinary" ? 1 : 0);
        }).pipe(Effect.provide(runtime), Effect.withTracer(tracer));
      }),
  );
});
