import { expect, it } from "@effect/vitest";
import {
  EventId,
  NodeId,
  ProviderSessionId,
  RunId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import { makeMcpTestBaseLayer } from "../../testkit/McpToolkitSupport.ts";
import {
  makeProviderSession,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TaskLoopAgents from "./TaskLoopAgents.ts";
import * as TaskLoopReactor from "./TaskLoopReactor.ts";
import * as TaskLoopService from "./TaskLoopService.ts";
import * as TaskLoopStore from "./TaskLoopStore.ts";

const services = TaskLoopService.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(TaskLoopStore.layer, TaskLoopAgents.layer)),
  Layer.provideMerge(makeMcpTestBaseLayer({ name: "task-loop-reactor" })),
);

it.effect.each(["default", "plan"] as const)(
  "leaves approvals and questions pending on a system child in %s mode",
  (interactionMode) =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const threads = yield* ThreadManagement.ThreadManagementService;
      const now = yield* DateTime.now;
      const parent = makeThread(ThreadId.make("parent"), now);
      const threadId = ThreadId.make("review");
      const thread = makeThread(threadId, now, {
        createdBy: "system",
        creationSource: "server",
        projectId: parent.projectId,
        lineage: {
          parentThreadId: parent.id,
          rootThreadId: parent.id,
          relationshipToParent: "subagent",
        },
        runtimeMode: "approval-required",
        interactionMode,
      });
      const session = makeProviderSession(ProviderSessionId.make("session"), now);
      const run = makeRun(threadId, RunId.make("run"), now, { status: "waiting" });
      const pending = (kind: "command" | "user_input"): OrchestrationV2DomainEvent => ({
        type: "runtime-request.updated",
        id: EventId.make("event:" + kind),
        threadId,
        runId: run.id,
        occurredAt: now,
        payload: {
          id: RuntimeRequestId.make("request:" + kind),
          nodeId: NodeId.make("node:" + kind),
          providerTurnId: null,
          nativeRequestRef: null,
          kind,
          status: "pending",
          responseCapability: { type: "live", providerSessionId: session.id },
          createdAt: now,
          resolvedAt: null,
        },
      });
      const requests = [pending("command"), pending("user_input")];
      yield* sink.write({
        events: [
          threadCreatedEvent("parent", parent),
          threadCreatedEvent("review", thread),
          {
            id: EventId.make("session"),
            type: "provider-session.attached",
            threadId,
            occurredAt: now,
            payload: session,
          },
          runEvent("run", "run.created", run),
          ...requests,
        ],
      });
      // Wait for the reactor to consume both events before reading the projection.
      const consumed = yield* Deferred.make<void>();
      yield* Deferred.await(consumed).pipe(
        Effect.provide(TaskLoopReactor.layer),
        Effect.provideService(Orchestrator.OrchestratorV2, {
          ...orchestrator,
          streamReactorEvents: () =>
            Stream.fromIterable(requests).pipe(Stream.onEnd(Deferred.succeed(consumed, undefined))),
        }),
      );
      const { runtimeRequests } = yield* threads.getThreadRecords(threadId, ["runtimeRequests"]);
      expect(runtimeRequests.map((request) => request.status)).toEqual(["pending", "pending"]);
    }).pipe(Effect.provide(services)),
);
