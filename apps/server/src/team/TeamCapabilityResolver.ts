import {
  WorkbenchRpcError,
  type WorkerProfile,
  type OrchestrationV2ThreadProjection,
  type RuntimeMode,
  type TeamDagNode,
} from "@t3tools/contracts";
import { resolveEffectiveCapabilityProfiles } from "@t3tools/shared/teamCapabilities";
import * as Effect from "effect/Effect";
import {
  resolveTargetModel,
  providerConstraints,
  withWorkspaceModels,
} from "../mcp/providerTarget.ts";
import {
  providerOptionDescriptors,
  refuseAgentModePick,
  resolveRuntimeMode,
  runtimeModeRank,
  resolveInteractionMode,
} from "../mcp/delegatedTaskModes.ts";
import {
  DispatchModeLimit,
  exceededDispatchModeLimit,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";

type Parent = Pick<OrchestrationV2ThreadProjection, "thread">;
const lower = (a: RuntimeMode, b: RuntimeMode | undefined) =>
  b !== undefined && runtimeModeRank(b) < runtimeModeRank(a) ? b : a;
export const make = Effect.fn("TeamCapabilityResolver.make")(function* (
  profilesById: Readonly<Record<string, WorkerProfile>>,
) {
  const settings = yield* ServerSettings.ServerSettingsService;
  const registry = yield* ProviderRegistry.ProviderRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const catalog = Effect.fn("TeamCapabilityResolver.catalog")(function* (
    parent: Parent,
    cwd: string,
    isGitRepo: boolean,
  ) {
    const providers = withWorkspaceModels(yield* registry.getProviders, cwd);
    const profiles = resolveEffectiveCapabilityProfiles({
      profiles: profilesById,
      settings: yield* settings.getSettings,
      projectId: parent.thread.projectId,
      threadModelSelection: parent.thread.modelSelection,
      providers,
      isGitRepo,
    });
    return { profiles, providers };
  });
  const resolve = Effect.fn("TeamCapabilityResolver.resolve")(function* (
    parent: Parent,
    node: Extract<TeamDagNode, { kind: "agent" }>,
    cwd: string,
    isGitRepo: boolean,
    offset = 0,
  ) {
    const { profiles, providers } = yield* catalog(parent, cwd, isGitRepo);
    const cap = Object.hasOwn(profiles, node.capability) ? profiles[node.capability] : undefined;
    if (!cap?.resolvedModel)
      return yield* new WorkbenchRpcError({
        code: "unavailable",
        message: "No runnable model for this capability.",
      });
    const { profile } = cap;
    const ceiling = yield* DispatchModeLimit;
    const runtimeMode = lower(
      lower(parent.thread.runtimeMode, settings.managedPolicy?.limits?.maxRuntimeMode),
      ceiling?.runtimeMode,
    );
    const interactionMode = yield* resolveInteractionMode(
      ceiling?.interactionMode === "plan" ? "plan" : parent.thread.interactionMode,
      profile.interactionMode,
    );
    const available = yield* adapters.list();
    // Keep offsets in the configured chain. Filtering out a newly unhealthy
    // primary first would skip the next model when retrying a failed attempt.
    for (const [fallback, { selection, health }] of cap.trail.entries()) {
      if (fallback < offset || health !== "ready") continue;
      const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
      if (
        !provider ||
        providerConstraints(provider, available.includes(selection.instanceId)).length
      )
        continue;
      const target = yield* resolveTargetModel({
        parent,
        provider,
        target: {
          providerInstanceId: selection.instanceId,
          model: selection.model,
          options: selection.options ?? [],
        },
        instanceDefaultModel: () => Effect.succeed(selection.model),
      }).pipe(
        Effect.catchIf(
          (error) => error.code === "model_unavailable",
          () => Effect.succeed(null),
        ),
      );
      if (!target) continue;
      const mode = yield* resolveRuntimeMode(
        lower(runtimeMode, profile.runtimeMode),
        "inherit",
        target,
      );
      if (target.supportedRuntimeModes?.length && !target.supportedRuntimeModes.includes(mode))
        continue;
      yield* refuseAgentModePick({
        callerRuntimeMode: "approval-required",
        descriptors: providerOptionDescriptors(provider),
        picked: target.modelSelection.options,
        held: undefined,
      });
      if (
        exceededDispatchModeLimit(
          { runtimeMode, interactionMode },
          { runtimeMode: mode, interactionMode },
        )
      )
        return yield* new WorkbenchRpcError({
          code: "forbidden",
          message: "Worker exceeds the dispatch limit.",
        });
      const isolated =
        isGitRepo &&
        (node.isolation === "worktree" ||
          cap.workspace === "isolated" ||
          !!node.allowedPathsOverride?.length);
      return {
        profile,
        model: target.modelSelection,
        isolated,
        fallback,
        runtimeMode: mode,
        interactionMode,
      };
    }
    return yield* new WorkbenchRpcError({
      code: "unavailable",
      message: "Capability fallback chain exhausted.",
    });
  });
  return { catalog, resolve };
});
