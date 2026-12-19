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
  WorkbenchPatchSpecInput,
  type Attempt,
  type Wave,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ProbeOutput } from "./ProbeReducer.ts";
import * as WorkbenchService from "./WorkbenchService.ts";
import * as WorkbenchStore from "./WorkbenchStore.ts";

const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const decodePatchInput = Schema.decodeEffect(WorkbenchPatchSpecInput);
const threadId = ThreadId.make("thread:workbench-service");
const projectId = ProjectId.make("project:workbench-service");
const instanceId = ProviderInstanceId.make("codex");
const model = { instanceId, model: "gpt-6" };
const provider = decodeProvider({
  instanceId,
  driver: "codex",
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-11-01T00:00:00.000Z",
  supportedRuntimeModes: ["approval-required"],
  models: [{ slug: model.model, name: model.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-service-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const withStore = <A, E, R>(program: Effect.Effect<A, E, R | WorkbenchStore.WorkbenchStore>) =>
  program.pipe(Effect.provide(WorkbenchStore.layer), Effect.scoped);

it.effect(
  "runs two Probe waves without blocking a human edit and applies their out-of-order results",
  () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const store = yield* WorkbenchStore.WorkbenchStore;
      const launched = yield* Queue.unbounded<{
        threadId: ThreadId;
        input: ThreadLaunch.ThreadLaunchInput;
      }>();
      const pending = new Map<ThreadId, Deferred.Deferred<ProbeOutput>>();
      const parent = makeThread(threadId, DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"), {
        projectId,
        modelSelection: model,
        providerInstanceId: instanceId,
        worktreePath: "/home/user/repo",
      });
      const threads = {
        getThreadRecords: () => Effect.succeed({ thread: parent }),
        getThreadShell: () => Effect.succeed(null),
        waitForThread: (input: { threadId: ThreadId }) => {
          const result = pending.get(input.threadId);
          if (!result) return Effect.die("No pending fake worker");
          return Deferred.await(result).pipe(
            Effect.map((value) => ({
              timedOut: false,
              run: { status: "completed", output: { value } },
            })),
          );
        },
      } as unknown as ThreadManagement.ThreadManagementService["Service"];
      const launches = {
        launch: (input: ThreadLaunch.ThreadLaunchInput) =>
          Effect.gen(function* () {
            const child = input.threadId;
            const messageId = input.initialMessage?.messageId;
            if (!child || !messageId) throw new Error("Worker launch omitted its identity");
            const result = yield* Deferred.make<ProbeOutput>();
            pending.set(child, result);
            yield* Queue.offer(launched, { threadId: child, input });
            return {
              threadId: child,
              projection: { runs: [{ id: RunId.make(`run:${child}`), userMessageId: messageId }] },
              resumed: false,
            };
          }),
      } as unknown as ThreadLaunch.ThreadLaunchService["Service"];
      const dependencies = Layer.mergeAll(
        Layer.succeed(WorkbenchStore.WorkbenchStore, store),
        Layer.succeed(ThreadManagement.ThreadManagementService, threads),
        Layer.succeed(ThreadLaunch.ThreadLaunchService, launches),
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:workbench")),
          getDescriptor: Effect.die("unused"),
        }),
        Layer.succeed(ServerSettings.ServerSettingsService, {
          getSettings: Effect.succeed(DEFAULT_SERVER_SETTINGS),
        } as unknown as ServerSettings.ServerSettingsService["Service"]),
        Layer.succeed(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([provider]),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
          list: () => Effect.succeed([instanceId]),
        } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
        Layer.succeed(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
      );
      yield* Effect.gen(function* () {
        const service = yield* WorkbenchService.WorkbenchService;
        const filename = path.join(config.stateDir, "workbench", "workbench.sqlite");
        expect((yield* service.get({ threadId })).spec).toBeNull();
        expect(yield* fs.exists(filename)).toBe(false);
        expect(pending.size).toBe(0);

        yield* service.patchSpec({
          threadId,
          requestId: "goal",
          patch: {
            blockId: "goal",
            expectedBlockVersion: 0,
            value: { kind: "goal", content: "Original goal" },
          },
        });
        const manual = yield* service.patchSpec({
          threadId,
          requestId: "manual-evidence",
          patch: {
            blockId: "manual",
            expectedBlockVersion: 0,
            value: {
              kind: "evidence",
              content: {
                claim: "Manual",
                source: { kind: "web", url: "https://example.test/manual" },
                attemptId: "forged-attempt",
                observedAt: "2000-01-01T00:00:00.000Z",
              },
            },
          },
        });
        expect(manual.specRevision).toBe(1);
        expect(manual.block).toMatchObject({
          kind: "evidence",
          content: {
            claim: "Manual",
            attemptId: expect.stringMatching(/^human\//),
            observedAt: expect.not.stringMatching(/^2000-/),
          },
        });
        const input = {
          threadId,
          kind: "probe" as const,
          intent: "Inspect",
          overrides: { participants: [model] },
        };
        const a = yield* service.startWave({ ...input, requestId: "wave-a" });
        const b = yield* service.startWave({ ...input, requestId: "wave-b" });
        if (!a.wave || !b.wave) throw new Error("Missing started waves");
        const started = [yield* Queue.take(launched), yield* Queue.take(launched)];
        expect(started.every(({ input }) => input.runtimeMode === "approval-required")).toBe(true);
        expect(started.every(({ input }) => input.workbenchCoordinatorId === threadId)).toBe(true);

        yield* service.patchSpec({
          threadId,
          requestId: "human-edit",
          patch: {
            blockId: "goal",
            expectedBlockVersion: 1,
            value: { kind: "goal", content: "Human goal" },
          },
        });
        const outputFor = (waveId: string) => {
          const child = started.find(({ threadId: childId }) =>
            childId.startsWith(`workbench/${waveId}-`),
          );
          const result = child && pending.get(child.threadId);
          if (!result) throw new Error("Missing fake worker");
          return result;
        };
        const waitForSuccess = (waveId: string) =>
          store.subscribe(threadId).pipe(
            Stream.filter((frame) =>
              frame.type === "snapshot"
                ? frame.state.waves.some(
                    (wave) => wave.id === waveId && wave.status === "succeeded",
                  )
                : frame.type === "delta" &&
                  frame.wave?.id === waveId &&
                  frame.wave.status === "succeeded",
            ),
            Stream.runHead,
          );
        yield* Deferred.succeed(outputFor(b.wave.id), {
          evidence: [
            { claim: "Finding B", source: { kind: "web", url: "https://example.test/b" } },
          ],
        });
        yield* waitForSuccess(b.wave.id);
        expect((yield* service.get({ threadId })).waves).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: a.wave.id, status: "running" }),
            expect.objectContaining({ id: b.wave.id, status: "succeeded" }),
          ]),
        );
        yield* Deferred.succeed(outputFor(a.wave.id), {
          evidence: [
            { claim: "Finding A", source: { kind: "web", url: "https://example.test/a" } },
          ],
        });
        yield* waitForSuccess(a.wave.id);
        const final = yield* service.get({ threadId });
        expect(final.spec).toMatchObject({ specRevision: 2 });
        expect(final.spec?.blocks.find((block) => block.blockId === "goal")).toMatchObject({
          content: "Human goal",
          lockedByHuman: true,
        });
        expect(
          final.spec?.blocks
            .flatMap((block) => (block.kind === "evidence" ? [block.content.claim] : []))
            .toSorted(),
        ).toEqual(["Finding A", "Finding B", "Manual"]);

        const title = final.spec?.title;
        if (!title) throw new Error("Missing spec title");
        const rename = yield* decodePatchInput({
          threadId,
          requestId: "rename",
          patch: { kind: "rename", title: "Edited spec", expectedTitle: title },
        });
        yield* service.patchSpec(rename);
        expect((yield* service.get({ threadId })).spec?.title).toBe("Edited spec");
        expect(
          yield* service
            .patchSpec({
              threadId,
              requestId: "rename-stale",
              patch: { kind: "rename", title: "Stale", expectedTitle: title },
            })
            .pipe(Effect.flip),
        ).toMatchObject({ code: "revision_conflict" });
        expect(
          yield* service
            .patchSpec(
              {
                threadId,
                requestId: "rename-agent",
                patch: { kind: "rename", title: "Agent", expectedTitle: "Edited spec" },
              },
              false,
            )
            .pipe(Effect.flip),
        ).toMatchObject({ code: "forbidden" });

        const patchSlice = (blockId: string, dependsOn: string[]) =>
          service.patchSpec({
            threadId,
            requestId: `create-${blockId}`,
            patch: {
              blockId,
              expectedBlockVersion: 0,
              value: { kind: "slice", content: { title: blockId, task: "Implement", dependsOn } },
            },
          });
        yield* patchSlice("slice-a", []);
        yield* patchSlice("slice-b", ["slice-a"]);
        const remove = (
          requestId: string,
          blockId: string,
          expectedBlockVersion: number,
          human = true,
        ) =>
          decodePatchInput({
            threadId,
            requestId,
            patch: { kind: "delete", blockId, expectedBlockVersion },
          }).pipe(Effect.flatMap((input) => service.patchSpec(input, human)));
        expect(yield* remove("delete-stale", "goal", 1).pipe(Effect.flip)).toMatchObject({
          code: "revision_conflict",
        });
        expect(yield* remove("delete-evidence", "manual", 1).pipe(Effect.flip)).toMatchObject({
          code: "invalid_request",
        });
        expect(yield* remove("delete-agent", "goal", 2, false).pipe(Effect.flip)).toMatchObject({
          code: "forbidden",
        });
        expect(yield* remove("delete-dependency", "slice-a", 1).pipe(Effect.flip)).toMatchObject({
          code: "invalid_request",
        });
        yield* remove("delete-dependent", "slice-b", 1);
        yield* remove("delete-slice", "slice-a", 1);
        yield* remove("delete-goal", "goal", 2);
        const remaining = (yield* service.get({ threadId })).spec?.blocks ?? [];
        expect(remaining.map((block) => block.blockId)).not.toContain("goal");
        expect(remaining.map((block) => block.blockId)).not.toContain("slice-a");
        expect(remaining.find((block) => block.blockId === "manual")?.kind).toBe("evidence");
      }).pipe(Effect.provide(WorkbenchService.layer.pipe(Layer.provide(dependencies))));
    }).pipe(Effect.provide(WorkbenchStore.layer), Effect.scoped, Effect.provide(layerTest)),
);

it.effect("marks an expired recovered attempt stale without launching another worker", () =>
  Effect.gen(function* () {
    const waveId = "wave:expired";
    const childThreadId = ThreadId.make("thread:expired-worker");
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* WorkbenchStore.WorkbenchStore;
        yield* store.transact({ threadId, projectId }, (state) => {
          const input = {
            specRevision: 0,
            blockVersions: {},
            sourceRefs: [],
            artifactIds: [],
            reads: [],
            target: { kind: "spec" as const },
          };
          const wave: Wave = {
            id: waveId,
            specId: state.spec.id,
            parentThreadId: threadId,
            kind: "probe",
            intent: "Inspect",
            input,
            status: "running",
            waitReasons: [],
            publishOutcome: "none",
            revision: 1,
            round: 1,
            budget: { maxAttempts: 1, maxRounds: 1, timeoutMs: 1000 },
            createdAt: state.at,
            updatedAt: state.at,
          };
          const attempt: Attempt = {
            id: "attempt:expired",
            waveId,
            slotId: "slot-1",
            generation: 1,
            round: 1,
            input,
            childThreadId,
            runId: RunId.make("run:expired"),
            status: "running",
            readOnly: "codex_sandbox",
            model,
            modelIdentity: { ...model, driver: "codex", confidence: "unknown" },
            startedAt: "1969-12-31T23:59:00.000Z",
          };
          return {
            wave,
            attempts: [attempt],
            context: {
              cwd: "/home/user/repo",
              packet: "Frozen",
              human: true,
              skills: [],
              grant: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                tools: ["t3_spec_read"],
              },
            },
          };
        });
      }),
    );
    yield* withStore(
      Effect.gen(function* () {
        const store = yield* WorkbenchStore.WorkbenchStore;
        let launches = 0;
        let parentReads = 0;
        const dependencies = Layer.mergeAll(
          Layer.succeed(WorkbenchStore.WorkbenchStore, store),
          Layer.succeed(ServerEnvironment.ServerEnvironment, {
            getEnvironmentId: Effect.succeed(EnvironmentId.make("environment:workbench")),
            getDescriptor: Effect.die("unused"),
          }),
          Layer.succeed(ThreadManagement.ThreadManagementService, {
            getThreadRecords: () =>
              Effect.sync(() => {
                parentReads++;
                throw new Error("Expired work must not launch");
              }),
            getThreadShell: () => Effect.succeed(null),
          } as unknown as ThreadManagement.ThreadManagementService["Service"]),
          Layer.succeed(ThreadLaunch.ThreadLaunchService, {
            launch: () =>
              Effect.sync(() => {
                launches++;
                throw new Error("Expired work must not launch");
              }),
          } as unknown as ThreadLaunch.ThreadLaunchService["Service"]),
          Layer.succeed(
            ServerSettings.ServerSettingsService,
            {} as ServerSettings.ServerSettingsService["Service"],
          ),
          Layer.succeed(
            ProviderRegistry.ProviderRegistry,
            {} as ProviderRegistry.ProviderRegistry["Service"],
          ),
          Layer.succeed(
            ProviderAdapterRegistry.ProviderAdapterRegistryV2,
            {} as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"],
          ),
          Layer.succeed(
            ProjectService.ProjectService,
            {} as ProjectService.ProjectService["Service"],
          ),
        );
        yield* Effect.gen(function* () {
          const service = yield* WorkbenchService.WorkbenchService;
          yield* service.recover;
          yield* store.subscribe(threadId).pipe(
            Stream.filter((frame) =>
              frame.type === "snapshot"
                ? frame.state.attempts.some(
                    (attempt) => attempt.id === "attempt:expired" && attempt.status === "stale",
                  )
                : frame.type === "delta" &&
                  !!frame.attempts?.some(
                    (attempt) => attempt.id === "attempt:expired" && attempt.status === "stale",
                  ),
            ),
            Stream.runHead,
          );
          const recovered = yield* service.get({ threadId });
          expect(recovered.attempts[0]).toMatchObject({
            status: "stale",
            error: "Attempt expired during recovery.",
          });
          expect(recovered.waves[0]?.status).toBe("failed");
          expect(yield* store.grant(childThreadId)).toBeNull();
          expect({ parentReads, launches }).toEqual({ parentReads: 0, launches: 0 });
        }).pipe(Effect.provide(WorkbenchService.layer.pipe(Layer.provide(dependencies))));
      }),
    );
  }).pipe(Effect.provide(layerTest)),
);
