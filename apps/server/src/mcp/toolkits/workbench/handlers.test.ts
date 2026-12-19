import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { McpSchema, McpServer } from "effect/ai";

import * as WorkbenchService from "../../../workbench/WorkbenchService.ts";
import * as WorkbenchStore from "../../../workbench/WorkbenchStore.ts";
import { finishAttempt, startWave } from "../../../workbench/WorkbenchEngine.ts";
import * as ServerConfig from "../../../config.ts";
import * as ServerEnvironment from "../../../environment/ServerEnvironment.ts";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as ThreadLaunch from "../../../orchestration-v2/ThreadLaunchService.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProjectService from "../../../project/ProjectService.ts";
import * as ServerSettings from "../../../serverSettings.ts";
import * as McpHttpServer from "../../McpHttpServer.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import * as McpToolAccessTestkit from "../../McpToolAccess.testkit.ts";
import * as WorkbenchHandlers from "./handlers.ts";
import { WorkbenchToolkit } from "./tools.ts";

const threadId = ThreadId.make("thread:caller");
const otherThread = ThreadId.make("thread:other");
const client = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "workbench-test", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "workbench-test", version: "1" },
  },
  getClient: Effect.die("unused"),
});
const scope = (caller: ThreadId | undefined): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("environment:workbench"),
  requestNamespace: "session:workbench",
  thread:
    caller === undefined
      ? undefined
      : {
          threadId: caller,
          providerSessionId: "session:workbench",
          providerInstanceId: ProviderInstanceId.make("codex"),
        },
  client:
    caller === undefined
      ? { sessionId: "outside", label: "Outside", access: "full-access" }
      : undefined,
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
});
const call = (
  name: string,
  args: { readonly [key: string]: Schema.Json },
  caller: McpInvocationContext.McpInvocationScope,
) =>
  McpServer.McpServer.pipe(
    Effect.flatMap((server) => server.callTool({ name, arguments: args })),
    Effect.provideService(McpInvocationContext.McpInvocationContext, caller),
    Effect.provideService(McpSchema.McpServerClient, client),
  );
const withWorkbench = <A, E, R>(
  test: Effect.Effect<A, E, R>,
  service: WorkbenchService.WorkbenchService["Service"],
) =>
  test.pipe(
    Effect.provide(
      McpHttpServer.toolkitRegistration(WorkbenchToolkit, WorkbenchHandlers.layer).pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(NodeCrypto.layer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(Layer.succeed(WorkbenchService.WorkbenchService, service)),
      ),
    ),
  );

it.effect(
  "binds real workbench handlers to the calling thread and never exposes action approval",
  () =>
    Effect.gen(function* () {
      const calls: Array<{ kind: string; input: unknown; human?: boolean }> = [];
      const service = {
        readForAgent: (id: ThreadId) =>
          Effect.sync(
            () => (calls.push({ kind: "read", input: id }), { spec: null, waves: [], results: [] }),
          ),
        patchSpec: (input: unknown, human: boolean) =>
          Effect.sync(
            () => (calls.push({ kind: "patch", input, human }), { seq: 1, specRevision: 1 }),
          ),
        startWave: (input: unknown, human: boolean) =>
          Effect.sync(
            () => (calls.push({ kind: "start", input, human }), { seq: 2, specRevision: 1 }),
          ),
        control: (input: unknown, human: boolean) =>
          Effect.sync(
            () => (calls.push({ kind: "control", input, human }), { seq: 3, specRevision: 1 }),
          ),
        resolveAction: () =>
          Effect.sync(
            () => (calls.push({ kind: "resolve", input: null }), { seq: 4, specRevision: 1 }),
          ),
      } as unknown as WorkbenchService.WorkbenchService["Service"];
      const patch = {
        blockId: "goal",
        expectedBlockVersion: 1,
        value: { kind: "goal", content: "Proposed" },
      };
      yield* withWorkbench(
        Effect.gen(function* () {
          expect((yield* call("t3_spec_read", {}, scope(threadId))).isError).not.toBe(true);
          expect(
            (yield* call("t3_spec_propose", { requestId: "p", patch }, scope(threadId))).isError,
          ).not.toBe(true);
          expect(
            yield* call(
              "t3_spec_propose",
              { requestId: "forged", patch, threadId: otherThread },
              scope(threadId),
            ).pipe(Effect.flip),
          ).toMatchObject({ _tag: "InvalidParams" });
          expect(
            (yield* call(
              "t3_wave",
              {
                request: {
                  requestId: "arena",
                  kind: "arena",
                  intent: "Compare implementations",
                  overrides: {
                    participants: [
                      { instanceId: "codex", model: "gpt-6" },
                      { instanceId: "claude", model: "claude-test" },
                    ],
                    includeDirty: true,
                    gate: { executable: "node", args: ["--version"] },
                  },
                },
              },
              scope(threadId),
            )).isError,
          ).not.toBe(true);
          expect(
            (yield* call(
              "t3_wave",
              {
                request: {
                  requestId: "s",
                  kind: "probe",
                  intent: "Inspect",
                  threadId: otherThread,
                },
              },
              scope(threadId),
            )).isError,
          ).not.toBe(true);
          expect(
            (yield* call(
              "t3_wave",
              {
                request: {
                  requestId: "c",
                  waveId: "wave",
                  expectedRevision: 1,
                  command: "pause",
                  threadId: otherThread,
                },
              },
              scope(threadId),
            )).isError,
          ).not.toBe(true);
          const forged = yield* call(
            "t3_wave",
            {
              request: {
                requestId: "x",
                actionId: "action",
                digest: "a".repeat(64),
                kind: "resolve_decision",
                decision: "accept",
              },
            },
            scope(threadId),
          ).pipe(Effect.exit);
          expect(JSON.stringify(forged)).not.toContain('"kind":"resolve"');
        }),
        service,
      );
      expect(calls).toEqual([
        { kind: "read", input: threadId },
        { kind: "patch", input: { threadId, requestId: "p", patch }, human: false },
        {
          kind: "start",
          input: {
            threadId,
            requestId: "arena",
            kind: "arena",
            intent: "Compare implementations",
            overrides: {
              participants: [
                { instanceId: "codex", model: "gpt-6" },
                { instanceId: "claude", model: "claude-test" },
              ],
              includeDirty: true,
              gate: { executable: "node", args: ["--version"] },
            },
          },
          human: false,
        },
        {
          kind: "start",
          input: { threadId, requestId: "s", kind: "probe", intent: "Inspect" },
          human: false,
        },
        {
          kind: "control",
          input: {
            threadId,
            requestId: "c",
            waveId: "wave",
            expectedRevision: 1,
            command: "pause",
          },
          human: false,
        },
      ]);
    }),
);

it.effect(
  "hides all three tools from external MCP callers, including direct handler invocation",
  () =>
    Effect.gen(function* () {
      let reached = false;
      const service = {
        readForAgent: () => Effect.sync(() => ((reached = true), {})),
        patchSpec: () => Effect.sync(() => ((reached = true), {})),
        startWave: () => Effect.sync(() => ((reached = true), {})),
        control: () => Effect.sync(() => ((reached = true), {})),
      } as unknown as WorkbenchService.WorkbenchService["Service"];
      yield* withWorkbench(
        Effect.gen(function* () {
          for (const [name, args] of [
            ["t3_spec_read", {}],
            ["t3_spec_propose", { requestId: "p", patch: {} }],
            ["t3_wave", {}],
          ] as const) {
            const error = yield* call(name, args, scope(undefined)).pipe(Effect.flip);
            expect(error.message).toContain(`Tool '${name}' not found`);
          }
        }),
        service,
      );
      const result = yield* Effect.gen(function* () {
        const toolkit = yield* WorkbenchToolkit;
        return yield* toolkit.handle("t3_spec_read", {}).pipe(
          Stream.unwrap,
          Stream.runCollect,
          Effect.map((parts) => parts.at(-1)?.result),
        );
      }).pipe(
        Effect.provide(
          McpToolAccess.HandlersLayer.layer(WorkbenchHandlers.layer).pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                Layer.succeed(McpInvocationContext.McpInvocationContext, scope(undefined)),
                Layer.succeed(WorkbenchService.WorkbenchService, service),
                McpToolAccessTestkit.liveThreadsLayer,
                NodeCrypto.layer,
              ),
            ),
          ),
        ),
      );
      expect(result).toMatchObject({ code: "thread_credential_required" });
      expect(reached).toBe(false);
    }),
);

it.effect("lets a Council worker read only frozen input, not a sibling's submitted opinion", () =>
  Effect.gen(function* () {
    const store = yield* WorkbenchStore.WorkbenchStore;
    const projectId = ProjectId.make("project:council-isolation");
    const environmentId = EnvironmentId.make("environment:workbench");
    const participant = (n: number) => {
      const instanceId = ProviderInstanceId.make(`provider-${n}`);
      const model = `model-${n}`;
      return {
        model: { instanceId, model },
        modelIdentity: { instanceId, model, driver: "codex", confidence: "unknown" as const },
        readOnly: "no_tools" as const,
      };
    };
    const prepared: Parameters<typeof startWave>[2] = {
      habits: undefined,
      context: {
        cwd: "/home/user",
        packet: "",
        human: true,
        skills: [],
        grant: {
          runtimeMode: "approval-required",
          interactionMode: "default",
          tools: ["t3_spec_read", "t3_submit_output"],
        },
      },
      participants: [participant(1), participant(2)],
    };
    const resource = { threadId, projectId };
    const started = yield* store.transact(resource, (state) =>
      startWave(
        state,
        { threadId, requestId: "council", kind: "council", intent: "Review independently" },
        prepared,
      ),
    );
    const waveId = started?.wave?.id;
    const [first, second] = (yield* store.get(threadId)).attempts;
    if (!waveId || !first || !second?.childThreadId)
      throw new Error("Missing Council participants");
    const worker = second.childThreadId;
    const siblingSecret = "Sibling-private-opinion";
    yield* store.transact({ ...resource, waveId }, (state) =>
      finishAttempt(
        environmentId,
        state,
        { threadId, waveId, attemptId: first.id, generation: first.generation, kind: "dispatch" },
        {
          kind: "opinion",
          value: {
            option: siblingSecret,
            rationale: "Private until round end",
            claims: [],
            openQuestions: [],
          },
        },
      ),
    );
    yield* store.transact({ ...resource, waveId }, (state) => {
      const attempt = state.attempts.find((item) => item.id === second.id);
      if (!state.wave || !attempt) throw new Error("Missing active attempt");
      return {
        wave: { ...state.wave, revision: state.wave.revision + 1 },
        attempts: [{ ...attempt, status: "running" }],
      };
    });
    const siblingArtifact = `result-${first.id}`;
    expect((yield* store.artifact(threadId, siblingArtifact))?.body).toContain(siblingSecret);

    const threads = {
      getThreadShell: (id: ThreadId) =>
        Effect.succeed({
          ...McpToolAccessTestkit.liveThreadShell(id),
          lineage: {
            rootThreadId: threadId,
            parentThreadId: threadId,
            relationshipToParent: null,
            workbenchWorker: true,
          },
        }),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const dependencies = Layer.mergeAll(
      Layer.succeed(WorkbenchStore.WorkbenchStore, store),
      Layer.succeed(ThreadManagement.ThreadManagementService, threads),
      Layer.succeed(ServerEnvironment.ServerEnvironment, {
        getEnvironmentId: Effect.succeed(environmentId),
        getDescriptor: Effect.die("unused"),
      }),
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
        ThreadLaunch.ThreadLaunchService,
        {} as ThreadLaunch.ThreadLaunchService["Service"],
      ),
      Layer.succeed(ProjectService.ProjectService, {} as ProjectService.ProjectService["Service"]),
    );
    const registration = McpHttpServer.toolkitRegistration(
      WorkbenchToolkit,
      WorkbenchHandlers.layer,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(NodeCrypto.layer),
      Layer.provide(WorkbenchService.layer),
      Layer.provide(dependencies),
    );
    yield* Effect.gen(function* () {
      const frozen = yield* call("t3_spec_read", {}, scope(worker));
      expect(frozen.isError).not.toBe(true);
      expect(JSON.stringify(frozen)).toContain("Review independently");
      expect(JSON.stringify(frozen)).not.toContain(siblingSecret);
      const denied = yield* call("t3_spec_read", { artifactId: siblingArtifact }, scope(worker));
      expect(JSON.stringify(denied)).not.toContain(siblingSecret);
      expect(JSON.stringify(denied)).toContain("Only this attempt's frozen input is available");
    }).pipe(Effect.provide(registration));
  }).pipe(
    Effect.provide(WorkbenchStore.layer),
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-isolation-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);
