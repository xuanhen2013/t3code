import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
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
import { type OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as Tracer from "effect/Tracer";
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
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";
import * as ProviderTurnControlService from "./ProviderTurnControlService.ts";
import * as ThreadMemoryService from "./ThreadMemoryService.ts";
import * as ThreadMemoryStore from "./ThreadMemoryStore.ts";

const root = ThreadId.make("thread:notes-root");
const child = ThreadId.make("thread:notes-child");
const grandchild = ThreadId.make("thread:notes-grandchild");
const other = ThreadId.make("thread:notes-other");
const remote = ThreadId.make("thread:notes-remote");
const remoteChild = ThreadId.make("thread:notes-remote-child");
const childTask = NodeId.make("task:notes-child");
const childRun = RunId.make("run:notes-child");
const driver = ProviderDriverKind.make("codex");
const instanceId = ProviderInstanceId.make("codex");
const appendHint =
  "After delegation, you may use t3_memory_append for brief, verified findings or decisions other agents need. No logs or secrets.";

const makeLayer = () => {
  const config = ServerConfig.layerTest(process.cwd(), { prefix: "t3-notes-service-test-" });
  const store = ThreadMemoryStore.layer.pipe(Layer.provide(config));
  const dependencies = Layer.mergeAll(
    makePersistenceLayers().layerAll,
    store,
    ServerSettings.layerTest({
      modelPresets: [
        {
          id: "preset-astra",
          alias: "Astra",
          providerInstanceId: instanceId,
          model: "test-model",
          options: [],
        },
        {
          id: "preset-coder",
          alias: "Coder",
          providerInstanceId: instanceId,
          model: "test-model",
          options: [],
        },
      ],
    }),
  );
  return ThreadMemoryService.layer.pipe(Layer.provideMerge(dependencies));
};

const seed = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const now = yield* DateTime.now;
  const threads = [
    makeThread(root, now),
    makeThread(child, now, {
      createdBy: "agent",
      creationSource: "server",
      lineage: { parentThreadId: root, relationshipToParent: "subagent", rootThreadId: root },
    }),
    makeThread(grandchild, now, {
      createdBy: "agent",
      creationSource: "server",
      lineage: { parentThreadId: child, relationshipToParent: "subagent", rootThreadId: root },
    }),
    makeThread(other, now),
    makeThread(remote, now, {
      createdBy: "agent",
      creationSource: "server",
      delegatedFrom: {
        environmentId: EnvironmentId.make("environment:other-machine"),
        threadId: ThreadId.make("thread:remote-parent"),
        title: "Remote parent",
      },
    }),
    makeThread(remoteChild, now, {
      createdBy: "agent",
      creationSource: "server",
      lineage: { parentThreadId: remote, relationshipToParent: "subagent", rootThreadId: remote },
    }),
  ];
  for (const thread of threads) {
    yield* projections.apply(threadCreatedEvent(`event:create:${thread.id}`, thread));
  }
  const task = {
    id: childTask,
    threadId: root,
    runId: null,
    parentNodeId: NodeId.make("node:notes-root"),
    origin: "app_owned",
    createdBy: "agent",
    driver,
    providerInstanceId: instanceId,
    providerThreadId: null,
    childThreadId: child,
    nativeTaskRef: null,
    prompt: "Review the notes.",
    title: null,
    model: "test-model",
    presetId: "preset-astra",
    presetAlias: "Astra",
    status: "running",
    result: null,
    startedAt: now,
    completedAt: null,
    updatedAt: now,
  } satisfies OrchestrationV2Subagent;
  yield* projections.apply({
    id: EventId.make("event:notes-child-task"),
    type: "subagent.updated",
    threadId: root,
    occurredAt: now,
    payload: task,
  });
  yield* projections.apply(
    runEvent(
      "event:notes-child-run",
      "run.created",
      makeRun(child, childRun, now, { delegatedTaskId: childTask, status: "running" }),
    ),
  );
});

it.layer(NodeServices.layer)("ThreadMemoryService", (it) => {
  it.effect("injects preset hints only for current human message mentions", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      const session = {};
      const ask = (text: string, createdBy: "user" | "agent" = "user") =>
        memory.prepareContext({ threadId: root, session, message: { createdBy, text } });

      const empty = yield* ask("Continue");
      expect(empty.text).toBe("");
      yield* empty.delivered;

      const astraHint =
        'If asked to involve @Astra (preset:Astra), call delegate_task(preset="Astra", task=...) before your own investigation. Skip mere mentions or questions about the preset.';
      expect((yield* ask("Ask @Astra")).text.split("\n")).toEqual([astraHint, appendHint]);
      const direct = yield* ask("Ask @ASTRA, then preset:Coder. @Astra can review.");
      expect(direct.text.split("\n")).toEqual([
        astraHint,
        'If asked to involve @Coder (preset:Coder), call delegate_task(preset="Coder", task=...) before your own investigation. Skip mere mentions or questions about the preset.',
        appendHint,
      ]);

      for (const text of [
        "Send mail to person@astra.example or read src/@Astra/file.ts",
        "`@Astra`\n```text\npreset:Coder\n```\n> @Astra was quoted",
        "Ask @Unknown",
      ]) {
        expect((yield* ask(text)).text).toBe("");
      }
      expect((yield* ask("Ask @Astra", "agent")).text).toBe("");
      const scheduled = yield* memory.prepareContext({
        threadId: root,
        session,
        message: {
          createdBy: "user",
          text: "Ask @Astra",
          scheduledTaskId: ScheduledTaskId.make("task:scheduled"),
        },
      });
      expect(scheduled.text).toBe("");

      yield* memory.update(root, { kind: "append", requestId: "note-mention", text: "@Astra" });
      const fromNotes = yield* ask("Continue without selecting a preset.");
      expect(fromNotes.text).toContain("@Astra");
      expect(fromNotes.text).not.toContain("delegate_task");
      expect(fromNotes.text).not.toContain("t3_memory_append");
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("suggests only appending notes on delegated completion after an empty revision", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      const session = {};
      const empty = yield* memory.prepareContext({
        threadId: root,
        session,
        message: { createdBy: "user", text: "Continue" },
      });
      yield* empty.delivered;
      const completion = yield* memory.prepareContext({
        threadId: root,
        session,
        message: {
          createdBy: "agent",
          text: "Delegated task finished.",
          delegatedCompletion: {
            parentRunId: RunId.make("run:notes-parent"),
            generation: 1,
            taskIds: [childTask],
          },
        },
      });
      expect(completion.text).toBe(appendHint);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "keeps preset hints without suggesting writes in plan, subagent or remote threads",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        const plan = makeThread(root, yield* DateTime.now, { interactionMode: "plan" });
        for (const target of [
          { threadId: root, thread: plan },
          { threadId: child },
          { threadId: remote },
        ]) {
          const context = yield* memory.prepareContext({
            ...target,
            session: {},
            message: { createdBy: "user", text: "Ask @Astra" },
          });
          expect(context.text).toContain('preset="Astra"');
          expect(context.text).not.toContain("t3_memory_append");
        }
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("delivers preset hints on a real provider turn start", () =>
    Effect.gen(function* () {
      const captured = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const modelSelection = { instanceId, model: "test-model" };
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: "thread-memory-start" },
        ProviderAdapterRegistry.layerFromAdapters([
          makeCapturingCodexAdapter(captured, { response: "Done", modelSelection }),
        ]),
        {
          runEffectWorker: false,
          settings: {
            modelPresets: [
              {
                id: "preset-astra",
                alias: "Astra",
                providerInstanceId: instanceId,
                model: "test-model",
                options: [],
              },
              {
                id: "preset-coder",
                alias: "Coder",
                providerInstanceId: instanceId,
                model: "test-model",
                options: [],
              },
            ],
          },
        },
      );
      yield* Effect.gen(function* () {
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        const threadId = ThreadId.make("thread:notes-start");
        const messageId = MessageId.make("message:notes-start");
        const text = "Please ask @Astra.\n\n> @Coder is quoted here.\n\n```\npreset:Coder\n```";
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make("command:notes-start:create"),
          threadId,
          projectId: ProjectId.make("project:notes-start"),
          title: "Start with a preset",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
          createdBy: "user",
          creationSource: "web",
        });
        yield* memory.update(threadId, {
          kind: "append",
          requestId: "start-note",
          text: "Provider start shared finding",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make("command:notes-start:message"),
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
        expect(turns[0]?.text).toContain("Provider start shared finding");
        expect(turns[0]?.text).toContain("delegate_task");
        expect(turns[0]?.text).toContain(appendHint);
        expect(turns[0]?.text).not.toContain('preset="Coder"');
        const records = yield* orchestrator.getThreadRecords(threadId, ["messages"], {
          messageIds: [messageId],
        });
        expect(records.messages[0]?.text).toBe(text);
      }).pipe(Effect.provide(runtime));
    }),
  );

  it.effect(
    "redelivers only after a successful delivery, a revision change, or a fresh session",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        const session = {};
        const now = yield* DateTime.now;
        const providerThread = makeProviderThread(
          root,
          ProviderThreadId.make("provider-thread:notes-redelivery"),
          now,
          { nativeThreadRef: { driver, nativeId: "native-notes-redelivery", strength: "strong" } },
        );
        const otherProviderThread = makeProviderThread(
          other,
          ProviderThreadId.make("provider-thread:notes-other"),
          now,
          { nativeThreadRef: { driver, nativeId: "native-notes-other", strength: "strong" } },
        );
        const message = { createdBy: "user" as const, text: "Continue" };
        const prepare = (threadId = root, fresh = false, targetSession = session) =>
          memory.prepareContext({
            threadId,
            session: targetSession,
            providerThread: threadId === root ? providerThread : otherProviderThread,
            message,
            fresh,
          });

        expect((yield* prepare()).text).toBe("");
        yield* memory.update(root, { kind: "append", requestId: "one", text: "First note" });
        const pending = yield* prepare();
        expect(pending.text).toContain("First note");
        expect(pending.text).toMatch(/shared|notes|reference/i);
        expect((yield* prepare()).text).toContain("First note");
        yield* pending.delivered;
        expect((yield* prepare()).text).toBe("");
        expect((yield* prepare(root, true)).text).toContain("First note");
        expect((yield* prepare(root, false, {})).text).toContain("First note");

        yield* memory.update(child, { kind: "append", requestId: "two", text: "Second note" });
        const revised = yield* prepare();
        expect(revised.text).toContain("First note");
        expect(revised.text).toContain("Second note");
        yield* revised.delivered;
        expect((yield* prepare()).text).toBe("");

        yield* memory.update(other, { kind: "append", requestId: "other", text: "Other family" });
        yield* memory.update(other, {
          kind: "append",
          requestId: "other-next",
          text: "Other revision",
        });
        expect((yield* prepare(other)).text).toContain("Other family");
        expect((yield* prepare(other)).text).not.toContain("First note");
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("redelivers to a replacement native thread after failed resume", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      const now = yield* DateTime.now;
      const session = {};
      const providerThread = makeProviderThread(
        root,
        ProviderThreadId.make("provider-thread:notes-resume"),
        now,
        { nativeThreadRef: { driver, nativeId: "native-notes-original", strength: "strong" } },
      );
      const replacement = {
        ...providerThread,
        nativeThreadRef: {
          driver,
          nativeId: "native-notes-replacement",
          strength: "strong" as const,
        },
      };
      const prepare = () =>
        memory.prepareContext({
          threadId: root,
          session,
          message: { createdBy: "user", text: "Ask @Astra" },
        });
      yield* memory.update(root, { kind: "append", requestId: "resume", text: "Resume note" });

      const initial = (yield* prepare()).forProviderThread(providerThread);
      expect(initial.text).toContain("Resume note");
      yield* initial.delivered;

      const original = (yield* prepare()).forProviderThread(providerThread);
      expect(original.text).not.toContain("Resume note");
      expect(original.text).toContain('preset="Astra"');

      const pending = (yield* prepare()).forProviderThread(replacement);
      expect(pending.text).toContain("Resume note");
      expect(pending.text).toContain('preset="Astra"');
      expect((yield* prepare()).forProviderThread(providerThread).text).not.toContain(
        "Resume note",
      );
      const retry = (yield* prepare()).forProviderThread(replacement);
      expect(retry.text).toContain("Resume note");
      yield* retry.delivered;

      const accepted = (yield* prepare()).forProviderThread(replacement);
      expect(accepted.text).not.toContain("Resume note");
      expect(accepted.text).toContain('preset="Astra"');
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "uses the UTF-8 byte budget for inline notes and points to paged reading above it",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        const text = "界".repeat(512);
        yield* memory.update(root, { kind: "append", requestId: "at-limit", text });
        const prepare = () =>
          memory.prepareContext({
            threadId: root,
            session: {},
            message: { createdBy: "user", text: "Continue" },
          });
        expect((yield* prepare()).text).toContain(text);
        yield* memory.update(root, { kind: "append", requestId: "above-limit", text: "x" });
        const large = (yield* prepare()).text;
        expect(large).toMatch(/t3_memory_read/);
        expect(large).not.toContain(text);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("keeps shared-note contents out of traces, logs, and error summaries", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      const secret = "PRIVATE_SHARED_NOTE_TRACE_MARKER";
      const recorded: unknown[] = [];
      const tracer = Tracer.make({
        span(options) {
          const span = new Tracer.NativeSpan(options);
          const end = span.end.bind(span);
          span.end = (endTime, exit) => {
            end(endTime, exit);
            recorded.push([...span.attributes]);
          };
          return span;
        },
      });
      const logs = Logger.layer(
        [Logger.make(({ message, cause }) => recorded.push({ message, cause }))],
        { mergeWithExisting: false },
      );
      yield* Effect.gen(function* () {
        yield* memory.update(root, { kind: "append", requestId: "private", text: secret });
        yield* memory.readPage(root);
        yield* memory.prepareContext({
          threadId: root,
          session: {},
          message: { createdBy: "user", text: "Continue" },
        });
        const error = yield* memory
          .append(root, secret + "x".repeat(64 * 1024), "oversized", null)
          .pipe(Effect.flip);
        expect(JSON.stringify(error)).not.toContain(secret);
        expect(error.message).not.toContain(secret);
      }).pipe(Effect.withTracer(tracer), Effect.provide(logs));
      expect(JSON.stringify(recorded)).not.toContain(secret);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("subscribes with a snapshot and sends only its family's revision notifications", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      yield* Effect.scoped(
        Effect.gen(function* () {
          const events = yield* Stream.toQueue(memory.subscribe(grandchild), {
            capacity: "unbounded",
          });
          const initial = yield* Queue.take(events);
          expect(initial).toMatchObject({
            type: "snapshot",
            snapshot: { revision: 0, blocks: [] },
          });
          yield* memory.update(other, {
            kind: "append",
            requestId: "unrelated",
            text: "Other family's note",
          });
          yield* memory.update(child, {
            kind: "append",
            requestId: "family",
            text: "Family note",
          });
          expect(yield* Queue.take(events)).toEqual({ type: "revision", revision: 1 });
          yield* memory.update(root, {
            kind: "append",
            requestId: "next",
            text: "Next note",
          });
          expect(yield* Queue.take(events)).toEqual({ type: "revision", revision: 2 });
        }),
      );
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "shares local descendants' notes while retaining authors and isolating other families",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        yield* memory.update(root, { kind: "append", requestId: "human", text: "Human note" });
        yield* memory.append(child, "Agent note", "agent", childRun);
        yield* memory.append(child, "Agent note", "agent", childRun);
        yield* memory.append(grandchild, "Grandchild note", "agent", null);
        yield* memory.update(other, { kind: "append", requestId: "other", text: "Private note" });

        const family = yield* memory.get(root);
        expect(yield* memory.get(child)).toEqual(family);
        expect(yield* memory.get(grandchild)).toEqual(family);
        expect(family.blocks.map((block) => block.text)).toEqual([
          "Human note",
          "Agent note",
          "Grandchild note",
        ]);
        expect(family.revision).toBe(3);
        expect(family.blocks[0]?.author.toLowerCase()).toContain("user");
        expect(family.blocks[1]?.author).toContain("Astra");
        expect(family.blocks[1]?.sourceThreadId).toBe(child);
        expect(family.blocks[1]?.sourceTaskId).toBe(childTask);
        expect(family.blocks[2]?.author).toBe("gpt-5.4");
        expect(family.blocks[2]?.sourceThreadId).toBe(grandchild);
        expect((yield* memory.get(other)).blocks.map((block) => block.text)).toEqual([
          "Private note",
        ]);
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("verifies a task's source and current text before adding it to shared notes", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      const projections = yield* ProjectionStore.ProjectionStoreV2;
      const now = yield* DateTime.now;
      const [seededTask] = (yield* projections.getThreadRecords(root, ["subagents"])).subagents;
      if (seededTask === undefined) return yield* Effect.die("Missing seeded child task");

      const nativeTaskId = NodeId.make("task:notes-native");
      const foreignTaskId = NodeId.make("task:notes-foreign");
      const tasks: ReadonlyArray<OrchestrationV2Subagent> = [
        { ...seededTask, progress: "Earlier update", result: "  Completed findings\n" },
        {
          ...seededTask,
          id: nativeTaskId,
          threadId: child,
          childThreadId: null,
          origin: "provider_native",
          presetAlias: "Native worker",
          progress: "  Running update\n",
          result: null,
        },
        {
          ...seededTask,
          id: foreignTaskId,
          threadId: other,
          childThreadId: null,
          origin: "provider_native",
          result: "Other family's result",
        },
      ];
      for (const task of tasks) {
        yield* projections.apply({
          id: EventId.make(`event:notes-source:${task.id}`),
          type: "subagent.updated",
          threadId: task.threadId,
          occurredAt: now,
          payload: task,
        });
      }

      const completed = yield* memory.update(root, {
        kind: "append",
        requestId: "copy-completed",
        text: "Completed findings",
        sourceThreadId: child,
        sourceTaskId: childTask,
      });
      expect(completed.status).toBe("ok");
      expect(completed.snapshot.blocks).toMatchObject([
        {
          text: "Completed findings",
          author: "Astra",
          authorDriverKind: driver,
          sourceThreadId: child,
          sourceTaskId: childTask,
        },
      ]);

      const progress = yield* memory.update(child, {
        kind: "append",
        requestId: "copy-progress",
        text: "Running update",
        sourceThreadId: child,
        sourceTaskId: nativeTaskId,
      });
      expect(progress.status).toBe("ok");
      expect(progress.snapshot.blocks[1]).toMatchObject({
        text: "Running update",
        author: "Native worker",
        authorDriverKind: driver,
        sourceThreadId: child,
        sourceTaskId: nativeTaskId,
      });
      expect(progress.snapshot.revision).toBe(2);
      expect(yield* memory.get(root)).toEqual(progress.snapshot);
      expect(yield* memory.get(grandchild)).toEqual(progress.snapshot);
      yield* memory.update(other, {
        kind: "append",
        requestId: "other-control",
        text: "Other family's existing note",
      });
      const otherSnapshot = yield* memory.get(other);

      const rejected = [
        { name: "missing source thread", threadId: root, sourceTaskId: childTask },
        { name: "missing source task", threadId: root, sourceThreadId: child },
        {
          name: "unknown task",
          threadId: root,
          sourceThreadId: child,
          sourceTaskId: NodeId.make("task:unknown"),
        },
        {
          name: "wrong thread in family",
          threadId: root,
          sourceThreadId: grandchild,
          sourceTaskId: childTask,
        },
        {
          name: "wrong thread in another family",
          threadId: root,
          sourceThreadId: other,
          sourceTaskId: childTask,
        },
        {
          name: "modified result",
          threadId: root,
          sourceThreadId: child,
          sourceTaskId: childTask,
          text: "Forged findings",
        },
        {
          name: "stale progress",
          threadId: root,
          sourceThreadId: child,
          sourceTaskId: childTask,
          text: "Earlier update",
        },
        {
          name: "task belongs to another thread in family",
          threadId: child,
          sourceThreadId: child,
          sourceTaskId: childTask,
        },
        {
          name: "foreign task",
          threadId: root,
          sourceThreadId: other,
          sourceTaskId: foreignTaskId,
          text: "Other family's result",
        },
        { name: "foreign caller", threadId: other, sourceThreadId: child, sourceTaskId: childTask },
      ];
      for (const attempt of rejected) {
        const outcome = yield* Effect.result(
          memory.update(attempt.threadId, {
            kind: "append",
            requestId: attempt.name,
            text: attempt.text ?? "Completed findings",
            ...("sourceThreadId" in attempt ? { sourceThreadId: attempt.sourceThreadId } : {}),
            ...("sourceTaskId" in attempt ? { sourceTaskId: attempt.sourceTaskId } : {}),
          }),
        );
        expect(outcome._tag, attempt.name).toBe("Failure");
        if (outcome._tag === "Failure")
          expect(outcome.failure.code, attempt.name).toBe("unavailable");
      }
      expect(yield* memory.get(root)).toEqual(progress.snapshot);
      expect(yield* memory.get(other)).toEqual(otherSnapshot);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "pages the complete UTF-8 note through the caller's family without leaking another family",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        const text = `${"a".repeat(4095)}🙂${"界".repeat(3000)}end`;
        yield* memory.append(child, text, "page-source", childRun);
        yield* memory.update(other, { kind: "append", requestId: "other", text: "Other secret" });
        const parts: string[] = [];
        const cursors = new Set<string>();
        let cursor: string | undefined;
        for (let pageNumber = 0; pageNumber < 20; pageNumber++) {
          const page = yield* memory.readPage(grandchild, cursor);
          expect(page.revision).toBe(1);
          expect(page.text).not.toContain("\uFFFD");
          expect(Buffer.byteLength(page.text, "utf8")).toBeLessThanOrEqual(4100);
          parts.push(page.text);
          cursor = page.nextCursor;
          if (cursor === undefined) break;
          expect(cursors.has(cursor)).toBe(false);
          cursors.add(cursor);
        }
        expect(cursor).toBeUndefined();
        expect(parts.length).toBeGreaterThan(1);
        expect(parts.join("")).toBe(text);
        const otherPage = yield* memory.readPage(other);
        expect(otherPage.text).toBe("Other secret");
        expect((yield* Effect.result(memory.readPage(root, "invalid-cursor")))._tag).toBe(
          "Failure",
        );
      }).pipe(Effect.provide(makeLayer())),
  );

  it.effect("marks remote families as restricted and never creates divergent local notes", () =>
    Effect.gen(function* () {
      yield* seed;
      const memory = yield* ThreadMemoryService.ThreadMemoryService;
      const store = yield* ThreadMemoryStore.ThreadMemoryStore;
      for (const threadId of [remote, remoteChild]) {
        const prepared = yield* memory.prepareContext({
          threadId,
          session: {},
          message: { createdBy: "user", text: "Continue" },
        });
        expect(prepared.text).toMatch(/(shared notes|memory)/i);
        expect(prepared.text).toMatch(/remote|restrict|delegat|unavailable|machine/i);
        const write = yield* Effect.result(
          memory.append(threadId, "Must not fork", "remote", null),
        );
        expect(write._tag).toBe("Failure");
        const read = yield* Effect.result(memory.readPage(threadId));
        expect(read._tag).toBe("Failure");
      }
      expect((yield* store.get(remote)).blocks).toEqual([]);
    }).pipe(Effect.provide(makeLayer())),
  );

  it.effect(
    "delivers raw-message preset hints and shared notes through steering after provider acceptance",
    () =>
      Effect.gen(function* () {
        yield* seed;
        const memory = yield* ThreadMemoryService.ThreadMemoryService;
        const projections = yield* ProjectionStore.ProjectionStoreV2;
        const eventSink = yield* EventSink.EventSinkV2;
        const now = yield* DateTime.now;
        const providerSessionId = ProviderSessionId.make("session:notes-control");
        const providerThreadId = ProviderThreadId.make("provider-thread:notes-control");
        const providerTurnId = ProviderTurnId.make("provider-turn:notes-control");
        const runId = RunId.make("run:notes-control");
        const attemptId = RunAttemptId.make("attempt:notes-control");
        const nodeId = NodeId.make("node:notes-control");
        const messageId = MessageId.make("message:notes-control");
        const providerThread = makeProviderThread(root, providerThreadId, now, {
          providerSessionId,
          nativeThreadRef: { driver, nativeId: "native-notes-control", strength: "strong" },
          status: "active",
        });
        yield* projections.apply(
          providerThreadUpdatedEvent("event:notes-provider-thread", providerThread),
        );
        yield* projections.apply(
          runEvent(
            "event:notes-control-run",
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
          id: EventId.make("event:notes-control-attempt"),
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
          id: EventId.make("event:notes-control-turn"),
          type: "provider-turn.updated",
          threadId: root,
          occurredAt: now,
          payload: {
            id: providerTurnId,
            providerThreadId,
            nodeId,
            runAttemptId: attemptId,
            nativeTurnRef: { driver, nativeId: "native-notes-turn", strength: "strong" },
            ordinal: 1,
            status: "running",
            startedAt: now,
            completedAt: null,
          },
        });
        const raw = "Please ask @Astra.\n\n> @Coder is quoted.";
        yield* projections.apply(
          messageUpdatedEvent(
            "event:notes-control-message",
            makeMessage(root, messageId, now, { role: "user", runId, nodeId, text: raw }),
          ),
        );
        yield* memory.update(root, {
          kind: "append",
          requestId: "control-note",
          text: "Shared finding",
        });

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
              Layer.succeed(ThreadMemoryService.ThreadMemoryService, memory),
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

          yield* projections.apply(
            providerThreadUpdatedEvent("event:notes-provider-thread-replacement", {
              ...providerThread,
              nativeThreadRef: {
                driver,
                nativeId: "native-notes-control-replacement",
                strength: "strong",
              },
            }),
          );
          decline = true;
          expect((yield* Effect.result(control.steer(input)))._tag).toBe("Failure");
          yield* control.steer(input);
          yield* control.steer(input);

          expect(sent).toHaveLength(6);
          for (const text of sent) {
            expect(text).toContain("delegate_task");
            expect(text).toContain(appendHint);
            expect(text).toContain("Astra");
            expect(text).not.toContain('preset="Coder"');
            expect(text).toContain(raw);
          }
          for (const index of [0, 1, 3, 4]) {
            expect(sent[index]).toContain("Shared finding");
          }
          for (const index of [2, 5]) {
            expect(sent[index]).not.toContain("Shared finding");
          }
          expect((yield* projections.getProviderControlContext(root, input)).message?.text).toBe(
            raw,
          );

          yield* projections.apply({
            id: EventId.make("event:notes-plan"),
            type: "thread.interaction-mode-updated",
            threadId: root,
            occurredAt: now,
            payload: { ...(yield* projections.getThread(root)), interactionMode: "plan" },
          });
          yield* control.steer(input);
          expect(sent[6]).toContain('preset="Astra"');
          expect(sent[6]).not.toContain("t3_memory_append");
        }).pipe(Effect.provide(layerControl));
      }).pipe(Effect.provide(makeLayer())),
  );
});
