import { expect, it } from "@effect/vitest";
import {
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2RuntimeRequest,
  OrchestrationV2ThreadShell,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TaskLoopReactor from "./TaskLoopReactor.ts";

const threadId = ThreadId.make("thread:readonly-review");
const now = DateTime.makeUnsafe("2026-10-01T00:00:00.000Z");
const request = (
  kind: OrchestrationV2RuntimeRequest["kind"],
  extra: Partial<OrchestrationV2RuntimeRequest> = {},
): OrchestrationV2RuntimeRequest => ({
  id: RuntimeRequestId.make(`request:${kind}`),
  nodeId: NodeId.make(`node:${kind}`),
  providerTurnId: null,
  nativeRequestRef: null,
  kind,
  status: "pending",
  responseCapability: {
    type: "live",
    providerSessionId: ProviderSessionId.make("session:review"),
  },
  createdAt: now,
  resolvedAt: null,
  ...extra,
});

const reviewShell = {
  id: threadId,
  createdBy: "system",
  creationSource: "server",
  interactionMode: "plan",
  lineage: {
    parentThreadId: ThreadId.make("thread:parent"),
    relationshipToParent: "subagent",
    rootThreadId: ThreadId.make("thread:parent"),
  },
} as OrchestrationV2ThreadShell;

const exercise = (
  shell: OrchestrationV2ThreadShell | null,
  requests: readonly OrchestrationV2RuntimeRequest[],
) => {
  const commands: Array<Parameters<ThreadManagement.ThreadManagementServiceShape["dispatch"]>[0]> =
    [];
  const threads = {
    getThreadShell: () => Effect.succeed(shell),
    dispatch: (command: (typeof commands)[number]) =>
      Effect.sync(() => {
        commands.push(command);
        return { sequence: commands.length, storedEvents: [] };
      }),
  } as unknown as ThreadManagement.ThreadManagementServiceShape;
  return Effect.gen(function* () {
    for (const pending of requests)
      yield* TaskLoopReactor.onRuntimeRequestUpdated(threadId, pending);
    return commands;
  }).pipe(Effect.provideService(ThreadManagement.ThreadManagementService, threads));
};

it.effect("declines reviewer approvals and questions without granting permission", () =>
  Effect.gen(function* () {
    const commands = yield* exercise(reviewShell, [
      request("command", {
        responseCapability: {
          type: "live",
          providerSessionId: ProviderSessionId.make("session:review"),
          supportsFeedback: true,
        },
      }),
      request("file-change"),
      request("user_input"),
      request("user_input", {
        id: RuntimeRequestId.make("request:message-question"),
        responseCapability: { type: "message" },
      }),
      request("permission", { status: "resolved", resolvedAt: now }),
      request("auth_refresh"),
      request("dynamic_tool_call"),
      request("permission", {
        id: RuntimeRequestId.make("request:not-resumable"),
        responseCapability: { type: "not_resumable", reason: "provider stopped" },
      }),
    ]);
    expect(commands).toHaveLength(6);
    expect(commands[0]).toMatchObject({
      type: "runtime-request.respond",
      threadId,
      requestId: RuntimeRequestId.make("request:command"),
      decision: "decline",
      feedback: expect.stringMatching(/\S/),
    });
    expect(commands[1]).toMatchObject({
      type: "runtime-request.respond",
      threadId,
      requestId: RuntimeRequestId.make("request:file-change"),
      decision: "decline",
    });
    expect(commands[1]).not.toHaveProperty("feedback");
    expect(
      commands.slice(2).map((command) => ("requestId" in command ? command.requestId : null)),
    ).toEqual([
      RuntimeRequestId.make("request:user_input"),
      RuntimeRequestId.make("request:message-question"),
      RuntimeRequestId.make("request:auth_refresh"),
      RuntimeRequestId.make("request:dynamic_tool_call"),
    ]);
    for (const command of commands.slice(2)) {
      expect(command).toMatchObject({
        type: "runtime-request.respond",
        threadId,
        decision: expect.stringMatching(/^(decline|cancel)$/),
      });
      expect(command).not.toHaveProperty("answers");
      expect(command).not.toHaveProperty("feedback");
    }
  }),
);

it.effect("leaves ordinary, delegated, and development thread requests for their owners", () =>
  Effect.gen(function* () {
    const unrelated: readonly (OrchestrationV2ThreadShell | null)[] = [
      null,
      {
        ...reviewShell,
        createdBy: "user",
        lineage: { ...reviewShell.lineage, relationshipToParent: null },
      },
      { ...reviewShell, createdBy: "user" },
      { ...reviewShell, createdBy: "agent", creationSource: "mcp" },
      { ...reviewShell, createdBy: "agent", creationSource: "provider" },
      { ...reviewShell, createdBy: "system", interactionMode: "default" },
      { ...reviewShell, lineage: { ...reviewShell.lineage, relationshipToParent: null } },
      { ...reviewShell, lineage: { ...reviewShell.lineage, relationshipToParent: "fork" } },
    ];
    for (const shell of unrelated)
      expect(yield* exercise(shell, [request("command"), request("user_input")])).toEqual([]);
  }),
);

it.effect.each([true, false])(
  "rechecks a rejected reviewer response before retrying (still pending: %s)",
  (stillPending) =>
    Effect.gen(function* () {
      const pending = request("command");
      const rejected = yield* Deferred.make<void>();
      const attempts: Array<
        Parameters<ThreadManagement.ThreadManagementServiceShape["dispatch"]>[0]
      > = [];
      const rejectedIds = new Set<string>();
      const reads: Array<unknown> = [];
      let accepted = false;
      const threads = {
        getThreadShell: () => Effect.succeed(reviewShell),
        getThreadRecords: (id: ThreadId, fields: readonly string[], filter: unknown) =>
          Effect.sync(() => {
            reads.push({ id, fields, filter });
            return { runtimeRequests: stillPending ? [pending] : [] };
          }),
        dispatch: (command: (typeof attempts)[number]) =>
          Effect.gen(function* () {
            attempts.push(command);
            if (attempts.length === 1) {
              rejectedIds.add(command.commandId);
              yield* Deferred.succeed(rejected, undefined);
              return yield* new Orchestrator.OrchestratorCommandRejectedError({
                commandId: command.commandId,
                commandType: command.type,
              });
            }
            if (rejectedIds.has(command.commandId))
              return yield* new Orchestrator.OrchestratorCommandPreviouslyRejectedError({
                commandId: command.commandId,
                commandType: command.type,
                detail: "The rejected receipt was persisted.",
              });
            accepted = true;
            return { sequence: 1, storedEvents: [] };
          }),
      } as unknown as ThreadManagement.ThreadManagementServiceShape;
      const worker = yield* TaskLoopReactor.onRuntimeRequestUpdated(threadId, pending).pipe(
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
        Effect.forkChild,
      );
      yield* Deferred.await(rejected);
      yield* TestClock.adjust("50 millis");
      yield* Fiber.join(worker);
      expect(reads).toEqual([
        {
          id: threadId,
          fields: ["runtimeRequests"],
          filter: { runtimeRequestStatuses: ["pending"] },
        },
      ]);
      expect(attempts).toHaveLength(stillPending ? 2 : 1);
      expect(accepted).toBe(stillPending);
      if (stillPending) {
        expect(attempts[1]!.commandId).not.toBe(attempts[0]!.commandId);
        expect(attempts[1]).toMatchObject({
          type: "runtime-request.respond",
          threadId,
          requestId: pending.id,
          decision: "decline",
        });
      }
    }),
);
