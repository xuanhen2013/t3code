import { describe, expect, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import {
  EnvironmentId,
  OrchestratorMcpFailure,
  ProviderInstanceId,
  ThreadId,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { McpSchema, McpServer, Tool, Toolkit } from "effect/ai";

import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as WorkbenchStore from "../workbench/WorkbenchStore.ts";
import * as TeamToolPolicy from "./TeamToolPolicy.ts";

const directAndProxy = (name: string, args: Record<string, unknown> = {}) =>
  [
    { name, payload: args },
    { name: "tool_call", payload: { name, arguments: args } },
  ] as const;

const { teamToolAllowed } = TeamToolPolicy;

const restricted = { browser: false, device: false, delegate: false };
const enabled = { browser: true, device: true, delegate: true };

const nativeModeTarget = { options: { "_t3/session-mode": "yolo" } };
const remoteTarget = { environmentId: "environment:other" };
const modelTarget = { model: "test-model" };
const unsafeDelegations = [
  { task: "Run a child task", target: nativeModeTarget },
  { task: "Run a child task", target: { options: [{ id: "_t3/session-mode", value: "yolo" }] } },
  { task: "Run a child task", target: JSON.stringify(nativeModeTarget) },
  { task: "Run a child task", target: remoteTarget },
  { task: "Run a child task", target: JSON.stringify(remoteTarget) },
  { task: "Run a child task", runtimeMode: "auto-accept-edits" },
  { task: "Run a child task", runtimeMode: "auto" },
  { task: "Run a child task", runtimeMode: "full-access" },
] as const;
const safeDelegations = [
  { task: "Run a child task", runtimeMode: "inherit" },
  { task: "Run a child task", runtimeMode: "approval-required" },
  { task: "Run a child task", target: modelTarget },
  { task: "Run a child task", target: JSON.stringify(modelTarget) },
] as const;

describe("Team worker MCP tool policy", () => {
  it("does not let workers propose or steer a team even with all optional tools enabled", () => {
    for (const target of ["t3_team_propose", "t3_team_apply"]) {
      for (const { name, payload } of directAndProxy(target)) {
        expect(teamToolAllowed(enabled, name, payload), `${name} -> ${target}`).toBe(false);
      }
    }
  });

  it("enforces each profile's browser, device and delegation settings for direct and proxied calls", () => {
    for (const [target, capability] of [
      ["preview_open", "browser"],
      ["preview_snapshot", "browser"],
      ["device_list", "device"],
      ["device_open", "device"],
      ["device_screenshot", "device"],
      ["delegate_task", "delegate"],
    ] as const) {
      for (const { name, payload } of directAndProxy(target)) {
        expect(teamToolAllowed(restricted, name, payload), `${name} -> ${target}`).toBe(false);
        expect(
          teamToolAllowed({ ...restricted, [capability]: true }, name, payload),
          `${name} -> ${target}`,
        ).toBe(true);
      }
    }
  });

  it("does not let enabled delegation broaden the worker's permissions", () => {
    for (const args of unsafeDelegations) {
      for (const { name, payload } of directAndProxy("delegate_task", args)) {
        expect(teamToolAllowed(enabled, name, payload), `${name}: ${JSON.stringify(args)}`).toBe(
          false,
        );
      }
    }
    for (const args of safeDelegations) {
      for (const { name, payload } of directAndProxy("delegate_task", args)) {
        expect(teamToolAllowed(enabled, name, payload), `${name}: ${JSON.stringify(args)}`).toBe(
          true,
        );
      }
    }
  });

  it("does not let workers change environment settings or other threads through the proxy", () => {
    for (const target of [
      "t3_environment_preferences_update",
      "t3_mcp_server_update",
      "t3_project_update",
      "t3_thread_update",
      "t3_thread_send",
      "pull_request_create",
      "read_pull_request",
    ]) {
      for (const { name, payload } of directAndProxy(target, { threadId: "other-thread" })) {
        expect(teamToolAllowed(enabled, name, payload), `${name} -> ${target}`).toBe(false);
      }
    }
  });

  it("keeps reads and worker output available when optional tools are off", () => {
    for (const target of [
      "t3_thread_read",
      "t3_project_read",
      "pull_request_read",
      "pull_request_list",
      "read_pull_request_guide",
      "list_issues",
      "t3_submit_output",
    ]) {
      for (const { name, payload } of directAndProxy(target)) {
        expect(teamToolAllowed(restricted, name, payload), `${name} -> ${target}`).toBe(true);
      }
    }
    expect(teamToolAllowed(restricted, "t3_team_read", {})).toBe(false);
    expect(teamToolAllowed(restricted, "tool_search", { query: "team" })).toBe(true);
  });
});

it.effect(
  "enforces a workbench worker's frozen grant for direct, proxied and descendant calls",
  () =>
    Effect.gen(function* () {
      const parent = ThreadId.make("thread:workbench-parent");
      const worker = ThreadId.make("thread:workbench-worker");
      const descendant = ThreadId.make("thread:workbench-descendant");
      const shells = new Map([
        [parent, McpToolAccessTestkit.liveThreadShell(parent)],
        [
          worker,
          {
            ...McpToolAccessTestkit.liveThreadShell(worker),
            lineage: {
              rootThreadId: parent,
              parentThreadId: parent,
              relationshipToParent: null,
              workbenchWorker: true,
            },
          },
        ],
        [
          descendant,
          {
            ...McpToolAccessTestkit.liveThreadShell(descendant),
            lineage: {
              rootThreadId: parent,
              parentThreadId: worker,
              relationshipToParent: "subagent" as const,
            },
          },
        ],
      ]);
      let active = true;
      const workbench = {
        grant: (id: ThreadId) =>
          Effect.succeed(
            id === worker && active
              ? {
                  wave: { parentThreadId: parent },
                  context: { grant: { tools: ["t3_spec_read", "t3_submit_output"] } },
                }
              : null,
          ),
      } as unknown as WorkbenchStore.WorkbenchStore["Service"];
      const threads = {
        getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
      } as unknown as ThreadManagement.ThreadManagementService["Service"];
      const policy = yield* TeamToolPolicy.make.pipe(
        Effect.provideService(WorkbenchStore.WorkbenchStore, workbench),
        Effect.provideService(ThreadManagement.ThreadManagementService, threads),
      );
      for (const request of directAndProxy("t3_spec_read")) {
        expect(yield* policy(worker, request.name, { arguments: request.payload })).toBe(true);
        expect(yield* policy(descendant, request.name, { arguments: request.payload })).toBe(false);
      }
      for (const name of [
        "t3_thread_read",
        "t3_wave",
        "delegate_task",
        "workbench.resolveAction",
      ]) {
        for (const request of directAndProxy(name)) {
          expect(yield* policy(worker, request.name, { arguments: request.payload })).toBe(false);
        }
      }
      expect(
        yield* policy(worker, "tool_call", {
          arguments: { name: "tool_call", arguments: { name: "t3_spec_read" } },
        }),
      ).toBe(false);
      active = false;
      expect(yield* policy(worker, "t3_spec_read", { arguments: {} })).toBe(false);
      expect(yield* policy(parent, "t3_thread_read", { arguments: {} })).toBe(true);
    }),
);

it.effect("revokes a Build worker's tool grant when it leaves its assigned worktree", () =>
  Effect.gen(function* () {
    const parent = ThreadId.make("thread:build-parent");
    const worker = ThreadId.make("thread:build-slice-one");
    const sibling = ThreadId.make("thread:build-slice-two");
    const worktreePath = "/worktrees/build/slice-one";
    let shell = {
      ...McpToolAccessTestkit.liveThreadShell(worker),
      worktreePath,
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: "subagent" as const,
        workbenchWorker: true,
      },
    };
    const modelSelection = shell.modelSelection;
    const workbench = {
      grant: (id: ThreadId) =>
        Effect.succeed(
          id === worker
            ? {
                wave: { kind: "build", parentThreadId: parent },
                attempt: {
                  childThreadId: worker,
                  stage: "slice",
                  readOnly: "isolated",
                  worktreePath,
                  model: modelSelection,
                },
                context: {
                  cwd: "/project-root",
                  build: {},
                  grant: {
                    runtimeMode: "full-access",
                    interactionMode: "default",
                    tools: ["t3_spec_read", "t3_submit_output"],
                  },
                },
              }
            : null,
        ),
    } as unknown as WorkbenchStore.WorkbenchStore["Service"];
    const threads = {
      getThreadShell: (id: ThreadId) =>
        Effect.succeed(
          id === worker
            ? shell
            : id === sibling
              ? { ...shell, id: sibling, worktreePath: "/worktrees/build/slice-two" }
              : id === parent
                ? McpToolAccessTestkit.liveThreadShell(parent)
                : null,
        ),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const policy = yield* TeamToolPolicy.make.pipe(
      Effect.provideService(WorkbenchStore.WorkbenchStore, workbench),
      Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    );
    for (const request of directAndProxy("t3_spec_read")) {
      expect(yield* policy(worker, request.name, { arguments: request.payload })).toBe(true);
      expect(yield* policy(sibling, request.name, { arguments: request.payload })).toBe(false);
    }
    for (const [name, args] of [
      ["workbench.resolveAction", {}],
      ["t3_thread_read", { threadId: sibling }],
    ] as const) {
      for (const request of directAndProxy(name, args))
        expect(yield* policy(worker, request.name, { arguments: request.payload })).toBe(false);
    }
    shell = { ...shell, modelSelection: { ...modelSelection, model: "different-model" } };
    expect(yield* policy(worker, "t3_spec_read", { arguments: {} })).toBe(false);
    shell = { ...shell, modelSelection, worktreePath: "/worktrees/build/slice-two" };
    for (const request of directAndProxy("t3_spec_read"))
      expect(yield* policy(worker, request.name, { arguments: request.payload })).toBe(false);
  }),
);

it.effect("enforces workbench grants and fails closed for legacy workers over MCP", () =>
  Effect.gen(function* () {
    const parent = ThreadId.make("thread:coordinator");
    const legacy = ThreadId.make("thread:legacy-worker");
    const legacyChild = ThreadId.make("thread:legacy-descendant");
    const worker = ThreadId.make("thread:workbench-worker");
    const child = ThreadId.make("thread:workbench-descendant");
    const provider = ProviderInstanceId.make("codex");
    const shells = new Map([
      [parent, McpToolAccessTestkit.liveThreadShell(parent)],
      [
        legacy,
        {
          ...McpToolAccessTestkit.liveThreadShell(legacy),
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: "subagent" as const,
            teamWorker: true,
          },
        },
      ],
      [
        legacyChild,
        {
          ...McpToolAccessTestkit.liveThreadShell(legacyChild),
          lineage: {
            rootThreadId: parent,
            parentThreadId: legacy,
            relationshipToParent: "subagent" as const,
          },
        },
      ],
      [
        worker,
        {
          ...McpToolAccessTestkit.liveThreadShell(worker),
          lineage: {
            rootThreadId: parent,
            parentThreadId: parent,
            relationshipToParent: null,
            workbenchWorker: true,
          },
        },
      ],
      [
        child,
        {
          ...McpToolAccessTestkit.liveThreadShell(child),
          lineage: {
            rootThreadId: parent,
            parentThreadId: worker,
            relationshipToParent: "subagent" as const,
          },
        },
      ],
    ]);
    const workbench = {
      grant: (id: ThreadId) =>
        Effect.succeed(
          id === worker
            ? { wave: { parentThreadId: parent }, context: { grant: { tools: ["t3_spec_read"] } } }
            : null,
        ),
    } as unknown as WorkbenchStore.WorkbenchStore["Service"];
    const threads = {
      getThreadShell: (id: ThreadId) => Effect.succeed(shells.get(id) ?? null),
    } as unknown as ThreadManagement.ThreadManagementService["Service"];
    const reached: string[] = [];
    const probe = <Name extends string>(name: Name) =>
      Tool.make(name, {
        description: "Worker policy probe",
        parameters: Schema.Struct({ task: Schema.optional(Schema.String) }),
        success: Schema.Struct({ ran: Schema.Boolean }),
        failure: OrchestratorMcpFailure,
        failureMode: "return",
      });
    const probes = Toolkit.make(probe("t3_spec_read"), probe("delegate_task"));
    const record = (name: string) =>
      McpToolAccess.reads(() => Effect.sync(() => (reached.push(name), { ran: true })));
    const registration = McpHttpServer.toolkitRegistration(
      probes,
      McpToolAccess.toLayer(probes, {
        t3_spec_read: record("t3_spec_read"),
        delegate_task: record("delegate_task"),
      }),
    );
    const serverLayer = Layer.mergeAll(
      registration,
      McpHttpServer.layerToolSearch,
      McpHttpServer.layerTeamToolPolicy,
    ).pipe(
      Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
      Layer.provide(Layer.succeed(WorkbenchStore.WorkbenchStore, workbench)),
      Layer.provide(Layer.succeed(ThreadManagement.ThreadManagementService, threads)),
      Layer.provide(NodeCrypto.layer),
    );
    const client = McpSchema.McpServerClient.of({
      clientId: 1,
      protocolVersion: "2025-06-18",
      clientCapabilities: {},
      clientInfo: { name: "worker-policy-test", version: "1" },
      initializePayload: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "worker-policy-test", version: "1" },
      },
      getClient: Effect.die("unused"),
    });
    const call = (threadId: ThreadId, name: string, args: Record<string, unknown>) =>
      McpServer.McpServer.pipe(
        Effect.flatMap((server) => server.callTool({ name, arguments: args })),
        Effect.provideService(McpSchema.McpServerClient, client),
        Effect.provideService(McpInvocationContext.McpInvocationContext, {
          environmentId: EnvironmentId.make("environment:worker"),
          requestNamespace: "session:worker",
          thread: { threadId, providerSessionId: "session:worker", providerInstanceId: provider },
          client: undefined,
          capabilities: new Set(["orchestration"] as const),
          issuedAt: 0,
        }),
      );

    yield* Effect.gen(function* () {
      for (const threadId of [legacy, legacyChild, child]) {
        for (const target of ["t3_spec_read", "delegate_task"]) {
          for (const request of directAndProxy(target)) {
            yield* call(threadId, request.name, request.payload).pipe(Effect.flip);
          }
        }
      }
      for (const request of directAndProxy("delegate_task")) {
        yield* call(worker, request.name, request.payload).pipe(Effect.flip);
      }
      expect(reached).toEqual([]);
      for (const request of directAndProxy("t3_spec_read")) {
        expect((yield* call(worker, request.name, request.payload)).isError).not.toBe(true);
      }
      for (const request of directAndProxy("delegate_task")) {
        expect((yield* call(parent, request.name, request.payload)).isError).not.toBe(true);
      }
      expect(reached).toEqual(["t3_spec_read", "t3_spec_read", "delegate_task", "delegate_task"]);
    }).pipe(Effect.provide(serverLayer));
  }),
);
