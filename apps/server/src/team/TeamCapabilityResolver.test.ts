import { assert, it } from "@effect/vitest";
import {
  CapabilityProfile,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
  type ManagedPolicySummary,
  type RuntimeMode,
  type TeamDagNode,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistryMock from "../provider/testUtils/providerRegistryMock.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamCapabilityResolver from "./TeamCapabilityResolver.ts";

const projectId = ProjectId.make("project:team-capability");
const selection = (instanceId: string, model = "model") => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});
const first = selection("first");
const second = selection("second");
const decodeProfile = Schema.decodeUnknownSync(CapabilityProfile);
const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const profile = (overrides: Record<string, unknown> = {}) =>
  decodeProfile({
    primary: first,
    fallbacks: [],
    workspace: "shared",
    writePolicy: "allow",
    allowedPaths: [],
    tools: { browser: false, device: false, delegate: false },
    ...overrides,
  });
const provider = (instanceId: string, overrides: Record<string, unknown> = {}) =>
  decodeProvider({
    instanceId,
    driver: "codex",
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: [{ slug: "model", name: "Model", isCustom: false, capabilities: null }],
    slashCommands: [],
    skills: [],
    ...overrides,
  });
const agent = {
  id: "build",
  kind: "agent",
  title: "Build",
  capability: "coder",
  task: "Build it",
  isolation: "shared",
  dependsOn: [],
} satisfies Extract<TeamDagNode, { kind: "agent" }>;
const parent = (
  runtimeMode: RuntimeMode = "full-access",
  interactionMode: "default" | "plan" = "default",
) => ({
  thread: makeThread(
    ThreadId.make("thread:team-parent"),
    DateTime.makeUnsafe("2026-12-01T00:00:00.000Z"),
    {
      projectId,
      modelSelection: first,
      runtimeMode,
      interactionMode,
    },
  ),
});
const fixture = (
  options: {
    readonly profile?: ReturnType<typeof profile>;
    readonly providers?: ReadonlyArray<ServerProvider>;
    readonly adapters?: ReadonlyArray<ProviderInstanceId>;
    readonly policy?: ManagedPolicySummary;
  } = {},
) => {
  const providers = options.providers ?? [provider("first")];
  return TeamCapabilityResolver.make.pipe(
    Effect.provide(
      Layer.mergeAll(
        ServerSettings.layerTest(
          { capabilityProfiles: { coder: options.profile ?? profile() } },
          options.policy,
        ),
        ProviderRegistryMock.layer(providers),
        Layer.succeed(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
          list: () =>
            Effect.succeed(options.adapters ?? providers.map((entry) => entry.instanceId)),
          get: () => Effect.die("adapter execution is disabled in capability tests"),
        }),
      ),
    ),
  );
};

it.effect(
  "limits worker modes by the parent, managed policy, profile, dispatch, and provider",
  () =>
    Effect.gen(function* () {
      for (const row of [
        { parent: "auto", profile: "full-access", expected: "auto" },
        {
          parent: "full-access",
          profile: "full-access",
          policy: "auto-accept-edits",
          expected: "auto-accept-edits",
        },
        {
          parent: "full-access",
          profile: "approval-required",
          policy: "auto",
          expected: "approval-required",
        },
        {
          parent: "full-access",
          profile: "full-access",
          dispatch: "auto-accept-edits",
          expected: "auto-accept-edits",
        },
      ] as const) {
        const resolver = yield* fixture({
          profile: profile({ runtimeMode: row.profile }),
          ...("policy" in row
            ? {
                policy: {
                  organization: "Example",
                  lockedSettings: [],
                  limits: { maxRuntimeMode: row.policy },
                },
              }
            : {}),
        });
        const resolve = resolver.resolve(parent(row.parent), agent, "/workspace", true);
        const result = yield* "dispatch" in row
          ? resolve.pipe(
              Effect.provideService(DispatchModeLimit, {
                runtimeMode: row.dispatch,
                interactionMode: "plan",
              }),
            )
          : resolve;
        assert.equal(result.runtimeMode, row.expected);
        assert.equal(result.interactionMode, "dispatch" in row ? "plan" : "default");
      }
      const resolver = yield* fixture({
        providers: [
          provider("first", { supportedRuntimeModes: ["approval-required", "full-access"] }),
        ],
      });
      assert.equal(
        (yield* resolver.resolve(parent("auto"), agent, "/workspace", true)).runtimeMode,
        "approval-required",
      );
      const refusal = yield* (yield* fixture({ profile: profile({ interactionMode: "default" }) }))
        .resolve(parent("full-access", "plan"), agent, "/workspace", true)
        .pipe(Effect.flip);
      assert.equal(refusal._tag, "OrchestratorMcpFailure");
      if (refusal._tag === "OrchestratorMcpFailure")
        assert.equal(refusal.code, "interaction_mode_escalation_denied");
    }),
);

it.effect("falls back when a provider has no adapter or cannot enforce the requested ceiling", () =>
  Effect.gen(function* () {
    const alternatives = profile({ fallbacks: [second] });
    const noAdapter = yield* fixture({
      profile: alternatives,
      providers: [provider("first"), provider("second")],
      adapters: [second.instanceId],
    });
    const fallback = yield* noAdapter.resolve(parent(), agent, "/workspace", true);
    assert.equal(fallback.model.instanceId, second.instanceId);
    assert.equal(fallback.fallback, 1);
    const exhausted = yield* noAdapter
      .resolve(parent(), agent, "/workspace", true, 2)
      .pipe(Effect.flip);
    assert.equal(exhausted._tag, "TeamRpcError");
    if (exhausted._tag === "TeamRpcError") assert.equal(exhausted.code, "unavailable");

    const unsupported = yield* fixture({
      profile: alternatives,
      providers: [
        provider("first", { supportedRuntimeModes: ["full-access"] }),
        provider("second", { supportedRuntimeModes: ["approval-required"] }),
      ],
    });
    const narrowed = yield* unsupported.resolve(parent("auto"), agent, "/workspace", true);
    assert.equal(narrowed.model.instanceId, second.instanceId);
    assert.equal(narrowed.runtimeMode, "approval-required");
    assert.equal(narrowed.fallback, 1);

    const unavailable = yield* fixture({
      profile: alternatives,
      providers: [provider("first", { status: "error" }), provider("second")],
    });
    const catalog = yield* unavailable.catalog(parent(), "/workspace", true);
    assert.equal(catalog.profiles.coder?.health, "fallback_active");
    assert.equal(
      (yield* unavailable.resolve(parent(), agent, "/workspace", true)).model.instanceId,
      second.instanceId,
    );
  }),
);

it.effect("refuses a provider's native session mode even for a full-access parent", () =>
  Effect.gen(function* () {
    const mode = { id: "_t3/session-mode", value: "yolo" };
    const resolver = yield* fixture({
      profile: profile({ primary: { ...first, options: [mode] } }),
      providers: [
        provider("first", {
          models: [
            {
              slug: "model",
              name: "Model",
              isCustom: false,
              capabilities: {
                optionDescriptors: [
                  {
                    id: mode.id,
                    label: "Mode",
                    type: "select",
                    role: "mode",
                    options: [{ id: "yolo", label: "YOLO" }],
                  },
                ],
              },
            },
          ],
        }),
      ],
    });
    const error = yield* resolver.resolve(parent(), agent, "/workspace", true).pipe(Effect.flip);
    assert.equal(error._tag, "OrchestratorMcpFailure");
    if (error._tag === "OrchestratorMcpFailure")
      assert.equal(error.code, "runtime_mode_escalation_denied");
  }),
);

it.effect("requires isolated Git workspaces for restricted profiles and path overrides", () =>
  Effect.gen(function* () {
    for (const restricted of [
      profile({ writePolicy: "reject-changes" }),
      profile({ allowedPaths: ["src/"] }),
    ]) {
      const resolver = yield* fixture({ profile: restricted });
      assert.isTrue((yield* resolver.resolve(parent(), agent, "/workspace", true)).isolated);
    }
    const resolver = yield* fixture();
    assert.isFalse((yield* resolver.resolve(parent(), agent, "/workspace", true)).isolated);
    assert.isTrue(
      (yield* resolver.resolve(parent(), { ...agent, isolation: "worktree" }, "/workspace", true))
        .isolated,
    );
    assert.isTrue(
      (yield* resolver.resolve(
        parent(),
        { ...agent, allowedPathsOverride: ["src/"] },
        "/workspace",
        true,
      )).isolated,
    );
  }),
);
