import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  MessageId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { withWorkspaceWriteReservation } from "../workspace/workspaceLease.ts";
import { CodexProviderCapabilities } from "./Adapters/CodexAdapterSupport.ts";
import * as EffectWorker from "./EffectWorker.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";

it.live.each(["root", "worktree"] as const)(
  "holds an ordinary %s provider turn until a workspace publication releases its reservation",
  (workspace) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(
        yield* fs.makeTempDirectoryScoped({ prefix: "t3-turn-reservation-" }),
      );
      const worktree = path.join(root, "worktree");
      yield* fs.makeDirectory(worktree);
      const instanceId = ProviderInstanceId.make("codex");
      const projectId = ProjectId.make(`project:turn-reservation-${workspace}`);
      const threadId = ThreadId.make(`thread:turn-reservation-${workspace}`);
      const entered = yield* Deferred.make<void>();
      const blocked = yield* Deferred.make<void>();
      const released = yield* Deferred.make<void>();
      const reachedStart = yield* Deferred.make<void>();
      let watching = false;
      const adapter = {
        instanceId,
        driver: ProviderDriverKind.make("codex"),
        getCapabilities: () => Effect.succeed(CodexProviderCapabilities),
        planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
        openSession: () => Effect.die("The test stops before provider startup"),
      } as ProviderAdapter.ProviderAdapter["Service"];
      const database = SqlitePersistence.layerMemory;
      const runtime = ProviderReplayHarness.layerWithRegistry(
        { name: `turn-reservation-${workspace}` },
        ProviderAdapterRegistry.layerFromAdapters([adapter]),
        {
          databaseLayer: database,
          runEffectWorker: false,
          wrapProjectionStore: (store) => ({
            ...store,
            getTurnStartContext: (...args) =>
              store
                .getTurnStartContext(...args)
                .pipe(
                  Effect.tap(() =>
                    watching ? Deferred.succeed(reachedStart, undefined) : Effect.void,
                  ),
                ),
          }),
        },
      );
      const layer = Layer.mergeAll(
        database,
        ProjectStore.layer.pipe(Layer.provide(database)),
        runtime,
      ).pipe(Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)));
      yield* Effect.gen(function* () {
        const projects = yield* ProjectStore.ProjectStoreV2;
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
        const at = "2026-11-01T00:00:00.000Z";
        yield* projects.apply({
          aggregateKind: "project",
          aggregateId: projectId,
          sequence: 1,
          occurredAt: at,
          eventId: EventId.make(`event:${projectId}`),
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId,
            title: "Reservation",
            workspaceRoot: root,
            defaultModelSelection: null,
            scripts: [],
            createdAt: at,
            updatedAt: at,
          },
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          commandId: CommandId.make(`create:${threadId}`),
          threadId,
          projectId,
          title: "Ordinary thread",
          modelSelection: { instanceId, model: "gpt-test" },
          runtimeMode: "approval-required",
          interactionMode: "default",
          branch: null,
          worktreePath: workspace === "root" ? null : worktree,
          createdBy: "user",
          creationSource: "web",
        });
        yield* orchestrator.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(`send:${threadId}`),
          threadId,
          messageId: MessageId.make(`message:${threadId}`),
          text: "Start a normal provider turn",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
          createdBy: "user",
          creationSource: "web",
        });
        const reserved = yield* withWorkspaceWriteReservation(
          fs,
          path,
          workspace === "root" ? root : worktree,
          Deferred.succeed(entered, undefined).pipe(Effect.andThen(Deferred.await(released))),
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(entered);
        watching = true;
        const tracker: Quiescence.QuiescenceTracker = {
          busy: (effect) => effect,
          waiting: (effect) => Deferred.succeed(blocked, undefined).pipe(Effect.andThen(effect)),
          enqueue: () => () => {},
        };
        const starting = yield* worker
          .runOnce({ lane: "turns" })
          .pipe(
            Effect.provideService(Quiescence.Quiescence, tracker),
            Effect.forkChild({ startImmediately: true }),
          );
        yield* Deferred.await(blocked);
        expect(yield* Deferred.isDone(reachedStart)).toBe(false);
        yield* Deferred.succeed(released, undefined);
        yield* Fiber.join(reserved);
        yield* Deferred.await(reachedStart);
        yield* Fiber.interrupt(starting);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
