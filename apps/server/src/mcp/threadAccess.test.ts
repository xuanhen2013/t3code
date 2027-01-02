import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { isListedThreadLineage, isSystemSubagentThread } from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import {
  makeMcpTestBaseLayer,
  makeScriptedProviderAdapter,
} from "../../testkit/McpToolkitSupport.ts";
import {
  TEST_MODEL_SELECTION,
  TEST_PROVIDER_DRIVER,
  makeRun,
  makeThread,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as CommandReceiptStore from "../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as McpInvocationContext from "./McpInvocationContext.ts";
import { liveThreadShell } from "./McpToolAccess.testkit.ts";
import * as OrchestratorMcpService from "./OrchestratorMcpService.ts";
import { assertSendableThread, assertTargetWithinLimits, readThread } from "./threadAccess.ts";

const bareId = ThreadId.make("5d0b4a3e-8c1f-4a52-9d37-2f6c7e1b9a04");
const claudeCode: McpInvocationContext.McpClientCaller = {
  sessionId: "thread-access",
  label: "Claude Code",
  access: "full-access",
};
const client: McpInvocationContext.McpInvocationScope = {
  environmentId: EnvironmentId.make("environment:thread-access"),
  requestNamespace: "client:thread-access",
  thread: undefined,
  client: claudeCode,
  capabilities: new Set(["orchestration"]),
  issuedAt: 1,
};

const linksHint =
  "Thread ids belong to one environment: for a thread on a linked one, find it with `t3_environment_links` and pass its `environmentId` to a tool that takes one.";

it.effect("refuses MCP sends to system and native subagents but allows ordinary threads", () =>
  Effect.gen(function* () {
    const parent = ThreadId.make("thread:parent");
    const shell = liveThreadShell(bareId, { interactionMode: "plan" });
    const child = {
      ...shell,
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: "subagent" as const,
      },
    };
    for (const target of [
      { ...child, createdBy: "system" as const, creationSource: "server" as const },
      {
        ...child,
        createdBy: "system" as const,
        creationSource: "server" as const,
        interactionMode: "default" as const,
      },
      { ...child, creationSource: "provider" as const },
    ]) {
      const error = yield* assertSendableThread(target, parent).pipe(Effect.flip);
      expect(error.code).toBe("thread_not_sendable");
    }
    yield* assertSendableThread(shell, parent);
    yield* assertSendableThread({ ...child, createdBy: "agent", creationSource: "mcp" }, parent);
  }),
);

it.effect(
  "keeps TaskLoop children under their parent when a captain takes it over and rejects sends from both",
  () =>
    Effect.gen(function* () {
      const sink = yield* EventSink.EventSinkV2;
      const mcp = yield* OrchestratorMcpService.OrchestratorMcpService;
      const now = yield* DateTime.now;
      const parent = makeThread(ThreadId.make("parent"), now);
      const captain = makeThread(ThreadId.make("captain"), now, {
        projectId: parent.projectId,
        captain: { promotedAt: DateTime.formatIso(now) },
      });
      const threads = yield* ThreadManagement.ThreadManagementService;
      const caller = {
        ...client,
        client: undefined,
        thread: {
          threadId: parent.id,
          providerSessionId: "session",
          providerInstanceId: parent.providerInstanceId,
        },
      };
      yield* sink.write({
        events: [
          threadCreatedEvent("captain", captain),
          runEvent(
            "captain-run",
            "run.created",
            makeRun(captain.id, RunId.make("captain-run"), now, { status: "running" }),
          ),
          threadCreatedEvent("parent", parent),
          runEvent(
            "parent-run",
            "run.created",
            makeRun(parent.id, RunId.make("parent-run"), now, { status: "running" }),
          ),
        ],
      });
      for (const kind of ["development", "review"]) {
        const threadId = ThreadId.make(kind);
        const child = makeThread(threadId, now, {
          projectId: parent.projectId,
          createdBy: "system",
          creationSource: "server",
          interactionMode: "default",
          lineage: {
            rootThreadId: parent.id,
            parentThreadId: parent.id,
            relationshipToParent: "subagent",
          },
        });
        const run = makeRun(threadId, RunId.make(kind), now, {
          status: "running",
          ...(kind === "review" ? { outputSchema: { type: "object" } } : {}),
        });
        yield* sink.write({
          events: [threadCreatedEvent(kind, child), runEvent(kind + "-run", "run.created", run)],
        });
        const error = yield* mcp
          .sendToThread(caller, { threadId, message: "Steer the turn" })
          .pipe(Effect.flip);
        expect(error.code).toBe("thread_not_sendable");
      }
      const assign = (threadId: ThreadId) =>
        threads.dispatch({
          type: "thread.captain.assign",
          commandId: CommandId.make("assign:" + threadId),
          threadId,
          captainThreadId: captain.id,
        });
      yield* assign(parent.id);
      expect((yield* threads.getThreadShell(parent.id))?.lineage.parentThreadId).toBe(captain.id);
      for (const kind of ["development", "review"]) {
        const threadId = ThreadId.make(kind);
        yield* Effect.flip(assign(threadId));
        const shell = yield* threads.getThreadShell(threadId);
        expect(shell?.lineage.parentThreadId).toBe(parent.id);
        expect(isListedThreadLineage(shell!.lineage)).toBe(false);
        expect(isSystemSubagentThread(shell!)).toBe(true);
        const error = yield* mcp
          .sendToThread(
            {
              ...caller,
              capabilities: new Set(["orchestration", "captain"]),
              thread: { ...caller.thread, threadId: captain.id },
            },
            { threadId, message: "Steer the turn" },
          )
          .pipe(Effect.flip);
        expect(error.code).toBe("thread_not_sendable");
      }
    }).pipe(
      Effect.provide(
        OrchestratorMcpService.layer.pipe(
          Layer.provideMerge(
            makeMcpTestBaseLayer({
              name: "task-loop-send",
              settings: { captainsEnabled: true },
              adapterRegistry: ProviderAdapterRegistry.layerFromAdapters([
                makeScriptedProviderAdapter({
                  instanceId: TEST_MODEL_SELECTION.instanceId,
                  driver: TEST_PROVIDER_DRIVER,
                  model: TEST_MODEL_SELECTION.model,
                  cwd: process.cwd(),
                  capabilities: CodexProviderCapabilities,
                  turns: [],
                }),
              ]),
            }),
          ),
        ),
      ),
    ),
);

const makeThreadsLayer = () => {
  const layerDatabase = SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer));
  const layerOrchestrator = Layer.mergeAll(
    layerDatabase,
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer), Layer.provide(layerDatabase)),
    ProviderReplayHarness.layerWithRegistry(
      { name: "thread-access" },
      ProviderAdapterRegistry.layerFromAdapters([]),
      { databaseLayer: layerDatabase, runEffectWorker: false },
    ),
  );
  return ThreadManagement.layer.pipe(
    Layer.provide(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
  );
};

const readBare = (
  existing: ReadonlyArray<ThreadId>,
  scope: McpInvocationContext.McpInvocationScope = client,
  threadId: ThreadId = bareId,
) =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    for (const [index, id] of existing.entries()) {
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make(`create:${index}:${id}`),
        threadId: id,
        projectId: ProjectId.make("project:thread-access"),
        title: id,
        modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
    }
    return yield* readThread(threadId).pipe(Effect.flip);
  }).pipe(
    Effect.provideService(McpInvocationContext.McpInvocationContext, scope),
    Effect.provide(makeThreadsLayer()),
  );

it.effect("points a bare uuid at the mcp: thread it belongs to", () =>
  Effect.gen(function* () {
    const error = yield* readBare([ThreadId.make(`mcp:${bareId}`)]);

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`mcp:${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("points an attached thread's thread_ context id at the thread it names", () =>
  Effect.gen(function* () {
    const error = yield* readBare([bareId], client, ThreadId.make(`thread_${bareId}`));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toBe(
      `The thread was not found. Did you mean \`${bareId}\`? ${linksHint}`,
    );
  }),
);

it.effect("points a delegated task id without its thread: prefix at the child thread", () =>
  Effect.gen(function* () {
    const taskId = `delegated-task:command%3Amcp%3A${bareId}%3Adelegate-task%3A${bareId}`;
    const child = ThreadId.make(`thread:${taskId}`);

    for (const id of [taskId, `node:${taskId}`, decodeURIComponent(taskId)]) {
      const error = yield* readBare([child], client, ThreadId.make(id));

      expect(error.code).toBe("thread_not_found");
      expect(error.message).toBe(
        `The thread was not found. Did you mean \`${child}\`? ${linksHint}`,
      );
    }
  }),
);

it.effect("identifies the target and effective caller ceiling when a thread write is refused", () =>
  Effect.gen(function* () {
    for (const [runtimeMode, interactionMode, code] of [
      ["approval-required", "default", "runtime_mode_escalation_denied"],
      ["full-access", "plan", "interaction_mode_escalation_denied"],
      ["approval-required", "plan", "runtime_mode_escalation_denied"],
    ] as const) {
      const target = liveThreadShell(bareId, { runtimeMode: "full-access" });
      const error = yield* assertTargetWithinLimits({ runtimeMode, interactionMode }, target).pipe(
        Effect.flip,
      );

      expect(error.code).toBe(code);
      expect(error.message).toContain(bareId);
      expect(error.message).toContain("full-access/default");
      expect(error.message).toContain(`${runtimeMode}/${interactionMode}`);
      expect(error.message).not.toMatch(/child|parent mode/i);
    }
  }),
);

it.effect("tells callers when an environmentId was passed as threadId", () =>
  Effect.gen(function* () {
    const error = yield* readBare([], client, ThreadId.make(client.environmentId));

    expect(error.code).toBe("thread_not_found");
    expect(error.message).toContain("this environment's id, not a thread id");
    expect(error.message).toContain("t3-thread://v2/<environmentId>/<threadId>");
    expect(error.message).not.toContain("t3_environment_links");
  }),
);
