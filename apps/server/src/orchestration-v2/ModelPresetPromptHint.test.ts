import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import { makePersistenceLayers } from "../../testkit/PersistenceLayers.ts";
import {
  makeMessage,
  makeProviderSession,
  makeProviderThread,
  makeRun,
  makeThread,
  messageUpdatedEvent,
  providerThreadUpdatedEvent,
  runEvent,
  threadCreatedEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as McpAppModelContext from "../mcpApps/McpAppModelContext.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as EventSink from "./EventSink.ts";
import { modelPresetPromptHint } from "./ModelPresetPromptHint.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";

const root = ThreadId.make("thread:preset-root");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const modelPresets = ["Astra", "Coder"].map((alias) => ({
  id: "preset-" + alias.toLowerCase(),
  alias,
  providerInstanceId: instanceId,
  model: "test-model",
  options: [],
}));
const astraHint =
  'If asked to involve @Astra (preset:Astra), call delegate_task(preset="Astra", task=...) before your own investigation. Skip mere mentions or questions about the preset.';

it.layer(NodeServices.layer)("ModelPresetPromptHint", (it) => {
  it.effect("matches each preset once in the current human message only", () =>
    Effect.gen(function* () {
      const { getSettings } = yield* ServerSettings.ServerSettingsService;
      const ask = (text: string) => modelPresetPromptHint({ createdBy: "user", text }, getSettings);
      expect(yield* ask("Ask @Astra")).toBe(astraHint);
      expect(
        (yield* ask("Ask @ASTRA, then preset:Coder. @astra and PRESET:coder.")).split("\n"),
      ).toEqual([
        astraHint,
        'If asked to involve @Coder (preset:Coder), call delegate_task(preset="Coder", task=...) before your own investigation. Skip mere mentions or questions about the preset.',
      ]);
      for (const text of [
        "Send mail to person@astra.example or read src/@Astra/file.ts",
        "`@Astra`\n```text\npreset:Coder\n```\n> @Astra was quoted",
        'A quote from "@Astra" and “preset:Coder”',
        "Ask @Unknown",
      ]) {
        expect(yield* ask(text)).toBe("");
      }
      const unused = Effect.die("Ordinary chat and automated messages must skip settings");
      expect(yield* modelPresetPromptHint({ createdBy: "user", text: "Continue" }, unused)).toBe(
        "",
      );
      expect(yield* modelPresetPromptHint({ createdBy: "agent", text: "Ask @Astra" }, unused)).toBe(
        "",
      );
      expect(
        yield* modelPresetPromptHint(
          {
            createdBy: "user",
            text: "Ask @Astra",
            scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
          },
          unused,
        ),
      ).toBe("");
    }).pipe(Effect.provide(ServerSettings.layerTest({ modelPresets }))),
  );

  it.effect("delivers preset hints on a real provider turn start", () =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const modelSelection = { instanceId, model: "test-model" };
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "model-preset-start" },
        ProviderAdapterRegistry.layerFromAdapters([
          makeCapturingCodexAdapter(captured, { response: "Done", modelSelection }),
        ]),
        {
          runEffectWorker: false,
          settings: { modelPresets },
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const threadId = ThreadId.make("thread:preset-start");
        const messageId = MessageId.make("message:preset-start");
        const text = "Please ask @Astra.\n\n> @Coder is quoted here.\n\n```\npreset:Coder\n```";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:preset-start:create"),
          threadId,
          projectId: ProjectId.make("project:preset-start"),
          title: "Start with a preset",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:preset-start:message"),
          threadId,
          messageId,
          text,
          attachments: [],
          modelSelection,
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        yield* worker.drain();
        const turns = yield* Ref.get(captured);
        expect(turns).toHaveLength(1);
        expect(turns[0]?.text).toContain(text);
        expect(turns[0]?.text).toContain(astraHint);
        expect(turns[0]?.text).not.toContain('preset="Coder"');
        const records = yield* orchestrator.getThreadRecords(threadId, ["messages"], {
          messageIds: [messageId],
        });
        expect(records.messages[0]?.text).toBe(text);
      }).pipe(Effect.provide(runtime));
    }),
  );

  it.effect("uses the raw steering message on each attempt without changing persisted text", () =>
    Effect.gen(function* () {
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const eventSink = yield* EventSink.EventSinkV2;
      const now = yield* DateTime.now;
      yield* projections.apply(threadCreatedEvent("event:create", makeThread(root, now)));
      const providerSessionId = ProviderSessionId.make("session:preset-control");
      const providerThreadId = ProviderThreadId.make("provider-thread:preset-control");
      const providerTurnId = ProviderTurnId.make("provider-turn:preset-control");
      const runId = RunId.make("run:preset-control");
      const attemptId = RunAttemptId.make("attempt:preset-control");
      const nodeId = NodeId.make("node:preset-control");
      const messageId = MessageId.make("message:preset-control");
      const providerThread = makeProviderThread(root, providerThreadId, now, {
        providerSessionId,
        nativeThreadRef: { driver, nativeId: "native-preset-control", strength: "strong" },
        status: "active",
      });
      yield* projections.apply(
        providerThreadUpdatedEvent("event:preset-provider-thread", providerThread),
      );
      yield* projections.apply(
        runEvent(
          "event:preset-control-run",
          "run.created",
          makeRun(root, runId, now, {
            status: "running",
            providerThreadId,
            activeAttemptId: attemptId,
            rootNodeId: nodeId,
            userMessageId: messageId,
          }),
        ),
      );
      yield* projections.apply({
        id: EventId.make("event:preset-control-attempt"),
        type: "run-attempt.created",
        threadId: root,
        occurredAt: now,
        payload: {
          id: attemptId,
          runId,
          attemptOrdinal: 1,
          rootNodeId: nodeId,
          providerInstanceId: instanceId,
          providerThreadId,
          providerTurnId,
          reason: "initial",
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      yield* projections.apply({
        id: EventId.make("event:preset-control-turn"),
        type: "provider-turn.updated",
        threadId: root,
        occurredAt: now,
        payload: {
          id: providerTurnId,
          providerThreadId,
          nodeId,
          runAttemptId: attemptId,
          nativeTurnRef: { driver, nativeId: "native-preset-turn", strength: "strong" },
          ordinal: 1,
          status: "running",
          startedAt: now,
          completedAt: null,
        },
      });
      const raw = "Please ask @Astra.\n\n> @Coder is quoted.";
      yield* projections.apply(
        messageUpdatedEvent(
          "event:preset-control-message",
          makeMessage(root, messageId, now, { role: "user", runId, nodeId, text: raw }),
        ),
      );
      const sent: string[] = [];
      let decline = true;
      const unused = () => Effect.die("Unexpected provider operation");
      const session: ProviderAdapter.ProviderAdapterSessionRuntime = {
        instanceId,
        driver,
        providerSessionId,
        providerSession: makeProviderSession(providerSessionId, now),
        events: Stream.empty,
        ensureThread: unused,
        resumeThread: unused,
        startTurn: unused,
        steerTurn: (input) =>
          Effect.gen(function* () {
            sent.push(input.message.text);
            if (decline) {
              decline = false;
              return yield* new ProviderAdapter.ProviderAdapterSteerDeclinedError({
                driver,
                providerThreadId,
                providerTurnId,
              });
            }
          }),
        interruptTurn: unused,
        respondToRuntimeRequest: unused,
        unloadThread: () => Effect.void,
        readThreadSnapshot: unused,
        rollbackThread: unused,
        forkThread: unused,
      };
      const sessions = ProviderSessionManager.ProviderSessionManagerV2.of({
        shutdown: Effect.void,
        checkCompatible: () => Effect.void,
        open: unused,
        get: () => Effect.succeedSome(session),
        getOrReopen: () => Effect.succeed(session),
        isLive: () => Effect.succeed(true),
        close: () => Effect.void,
        closeInstance: () => Effect.void,
        release: () => Effect.void,
        detach: () => Effect.void,
        otherWorkingThreads: () => Effect.succeed([]),
        releaseUnlessBusy: () => Effect.succeed(true),
        forgetLoadedProviderThread: () => Effect.void,
        holdForTurnStart: (_input, effect) => effect,
        subscribePromptSuggestion: () => Stream.empty,
      });
      const layerControl = ProviderTurnControlService.layer.pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ProjectionStore.ProjectionStoreV2, projections),
            Layer.succeed(EventSink.EventSinkV2, eventSink),
            Layer.succeed(ProviderSessionManager.ProviderSessionManagerV2, sessions),
            ServerConfig.layerTest(process.cwd(), { prefix: "preset-control-" }),
            ServerSettings.layerTest({ modelPresets }),
            McpAppModelContext.layerEmpty,
          ),
        ),
      );
      yield* Effect.gen(function* () {
        const control = yield* ProviderTurnControlService.ProviderTurnControlServiceV2;
        const input = {
          threadId: root,
          providerSessionId,
          providerThreadId,
          providerTurnId,
          messageId,
        };
        expect((yield* Effect.result(control.steer(input)))._tag).toBe("Failure");
        yield* control.steer(input);
        yield* control.steer(input);

        expect(sent).toHaveLength(3);
        for (const text of sent) {
          expect(text).toContain(astraHint);
          expect(text).not.toContain('preset="Coder"');
          expect(text).toContain(raw);
        }
        expect((yield* projections.getProviderControlContext(root, input)).message?.text).toBe(raw);

        yield* projections.apply({
          id: EventId.make("event:preset-plan"),
          type: "thread.interaction-mode-updated",
          threadId: root,
          occurredAt: now,
          payload: { ...(yield* projections.getThread(root)), interactionMode: "plan" },
        });
        yield* control.steer(input);
        expect(sent[3]).toContain(astraHint);
      }).pipe(Effect.provide(layerControl));
    }).pipe(Effect.provide(makePersistenceLayers().layerAll)),
  );
});
