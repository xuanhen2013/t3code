import {
  OrchestratorMcpFailure,
  ProviderDriverKind,
  isProviderAvailable,
  type OrchestrationV2ThreadProjection,
  type OrchestratorMcpTarget,
  type ProviderOptionDescriptor,
  type ProviderOptionSelection,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import { withLegacyUltracodeEffort } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";
import { refuseAgentModePick } from "./delegatedTaskModes.ts";

const LISTED_MODEL_LIMIT = 8;
function failure(code: OrchestratorMcpFailure["code"], message: string) {
  return new OrchestratorMcpFailure({ code, message });
}
/** Names advertised slugs to retry with: same last `/` segment first, else a short list. */
function advertisedModelsHint(models: ReadonlyArray<ServerProviderModel>, requested: string) {
  const lastSegment = (slug: string) => slug.slice(slug.lastIndexOf("/") + 1).toLowerCase();
  const wanted = lastSegment(requested);
  const close = models.filter((model) => lastSegment(model.slug) === wanted);
  if (close.length > 0) {
    return `Did you mean ${close
      .slice(0, LISTED_MODEL_LIMIT)
      .map((model) => model.slug)
      .join(", ")}?`;
  }
  const listed = models
    .toSorted((a, b) => Number(a.isLegacy ?? false) - Number(b.isLegacy ?? false))
    .slice(0, LISTED_MODEL_LIMIT);
  const omitted = models.length - listed.length;
  return `Advertised models: ${listed.map((model) => model.slug).join(", ")}${
    omitted > 0 ? ` and ${omitted} more; orchestrator_capabilities with search finds them` : ""
  }.`;
}

const ACP_DRIVER_KIND = ProviderDriverKind.make("acpRegistry");

const advertisedModel = (provider: ServerProvider, model: string) =>
  provider.models.find((candidate) => candidate.slug === model) ??
  provider.models.find((candidate) =>
    candidate.aliases?.some((alias) => alias.toLowerCase() === model.toLowerCase()),
  );

/** Antigravity 1.3 IDs append the thinking level (`gemini-3.8-flash-high`); the agent still accepts them. */
function antigravitySuffixedModel(provider: ServerProvider, model: string) {
  if (provider.driver !== "antigravity" || advertisedModel(provider, model)) return;
  const separator = model.lastIndexOf("-");
  if (separator === -1) return;
  const family = model.slice(0, separator);
  const value = model.slice(separator + 1);
  const thinking = provider.models
    .find((candidate) => candidate.slug === family)
    ?.capabilities?.optionDescriptors?.find(
      (descriptor) => descriptor.type === "select" && descriptor.role === "reasoning",
    );
  if (thinking?.type === "select" && thinking.options.some((choice) => choice.id === value)) {
    return { model: family, thinking: { id: thinking.id, value } };
  }
}

/** A folder's own provider config can add models that only its workspace snapshot lists. */
export const withWorkspaceModels = (
  providers: ReadonlyArray<ServerProvider>,
  cwd: string | undefined,
): ReadonlyArray<ServerProvider> =>
  cwd === undefined
    ? providers
    : providers.map((provider) => {
        const models = provider.workspaceSnapshots?.find(
          (snapshot) => snapshot.cwd === cwd,
        )?.models;
        return models === undefined ? provider : { ...provider, models };
      });

const withV = (version: string) => (version.startsWith("v") ? version : `v${version}`);

/**
 * On the generic ACP driver an unlisted model can belong to the catalog another picked option
 * switches to (an agent's provider choice). Returns the listed model whose descriptors offer that
 * switch; the ACP session checks the model against the catalog the agent advertises after applying
 * it. Other drivers hand an unknown slug straight to their CLI, so they keep the up-front refusal.
 */
export const modelCatalogSwitchedByOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
) => {
  if (
    provider.driver !== ACP_DRIVER_KIND ||
    options === undefined ||
    advertisedModel(provider, model) !== undefined
  ) {
    return undefined;
  }
  return provider.models.find((candidate) =>
    options.some((selection) => {
      const descriptor = candidate.capabilities?.optionDescriptors?.find(
        (entry) => entry.id === selection.id,
      );
      return (
        descriptor?.type === "select" &&
        descriptor.role === undefined &&
        descriptor.currentValue !== selection.value &&
        descriptor.options.some((choice) => choice.id === selection.value)
      );
    }),
  );
};

/** A provider that lists no models accepts any slug. */
export const requireAdvertisedModel = (provider: ServerProvider, model: string) => {
  if (provider.models.length === 0 || advertisedModel(provider, model) !== undefined) {
    return Effect.void;
  }
  const updateRequired = provider.updateRequiredModels?.find(
    (candidate) => candidate.slug === model,
  );
  const detectedVersion = provider.installedVersion ?? provider.version;
  return Effect.fail(
    failure(
      "model_unavailable",
      updateRequired === undefined
        ? `Model ${model} is not advertised by provider ${provider.instanceId}. ${advertisedModelsHint(provider.models, model)}`
        : `Model ${model} needs provider ${provider.instanceId} at ${withV(updateRequired.minVersion)} or newer, but the detected CLI is ${detectedVersion === null ? "an unknown version" : withV(detectedVersion)}. Ask the user to update it or point the provider's binary path at a newer install.`,
    ),
  );
};

export function providerConstraints(
  provider: ServerProvider | undefined,
  supportsOrchestrationV2: boolean,
): ReadonlyArray<string> {
  const constraints: Array<string> = [];
  if (!supportsOrchestrationV2) {
    constraints.push("No V2 provider adapter is registered.");
  }
  if (provider === undefined) return constraints;
  if (!isProviderAvailable(provider)) {
    constraints.push(provider.unavailableReason ?? "Provider driver is unavailable.");
  }
  if (!provider.enabled) {
    constraints.push("Provider instance is disabled.");
    // Disabled snapshots contain placeholders for installation, health, and auth.
    return constraints;
  }
  if (!provider.installed) constraints.push("Provider executable is not installed.");
  if (provider.status === "error" || provider.status === "disabled") {
    constraints.push(provider.message ?? `Provider status is ${provider.status}.`);
  }
  if (provider.auth.status === "unauthenticated") {
    constraints.push("Provider is not authenticated.");
  }
  return constraints;
}

/** Older persisted selections or providers without descriptors can still hold options a model does not declare. */
export function knownOptions(
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<ProviderOptionSelection> | undefined {
  if (options === undefined || descriptors === undefined) return options;
  return options.filter((option) => descriptors.some((descriptor) => descriptor.id === option.id));
}

/** Skip checks without descriptors; reject duplicate IDs because consumers disagree on precedence. */
function invalidOptionSelections(
  selections: ReadonlyArray<ProviderOptionSelection>,
  descriptors: ReadonlyArray<ProviderOptionDescriptor> | undefined,
): ReadonlyArray<string> {
  const problems: Array<string> = [];
  const seen = new Set<string>();
  for (const selection of selections) {
    if (seen.has(selection.id)) {
      problems.push(`Option ${selection.id} was specified more than once.`);
      continue;
    }
    seen.add(selection.id);
    if (descriptors === undefined) continue;
    const descriptor = descriptors.find((candidate) => candidate.id === selection.id);
    if (descriptor === undefined) {
      const known = descriptors.map((candidate) => candidate.id).join(", ");
      problems.push(`Unknown option ${selection.id}; supported options: ${known || "none"}.`);
      continue;
    }
    if (descriptor.type === "boolean" && typeof selection.value !== "boolean") {
      problems.push(`Option ${selection.id} expects a boolean value.`);
      continue;
    }
    if (
      descriptor.type === "select" &&
      !descriptor.options.some((choice) => choice.id === selection.value)
    ) {
      const choices = descriptor.options.map((choice) => choice.id).join(", ");
      problems.push(`Option ${selection.id} must be one of: ${choices}.`);
    }
  }
  return problems;
}

/** Validate and normalize requested options against the model's advertised option descriptors. */
export const validateModelOptions = (
  provider: ServerProvider,
  model: string,
  options: ReadonlyArray<ProviderOptionSelection> | undefined,
  descriptorModel: ServerProviderModel | undefined = advertisedModel(provider, model),
): Effect.Effect<ReadonlyArray<ProviderOptionSelection> | undefined, OrchestratorMcpFailure> => {
  const descriptors = descriptorModel?.capabilities?.optionDescriptors;
  const normalized = withLegacyUltracodeEffort(descriptors, options);
  if (normalized === undefined) return Effect.undefined;
  const invalid = invalidOptionSelections(normalized, descriptors);
  return invalid.length > 0
    ? Effect.fail(
        failure(
          "invalid_request",
          `Model ${model} on provider ${provider.instanceId} rejected options: ${invalid.join(" ")}`,
        ),
      )
    : Effect.succeed(normalized);
};

export const resolveTargetModel = Effect.fn("ProviderTarget.resolveTargetModel")(function* (input: {
  readonly parent: Pick<OrchestrationV2ThreadProjection, "thread">;
  readonly provider: ServerProvider;
  readonly target: OrchestratorMcpTarget | undefined;
  readonly skipProjectEnablementFilter?: boolean;
  readonly skipAgentModeRefusal?: boolean;
  readonly instanceDefaultModel: (
    provider: ServerProvider,
  ) => Effect.Effect<string | undefined, OrchestratorMcpFailure>;
}) {
  const { provider, instanceDefaultModel } = input;
  const instanceId = provider.instanceId;
  const inheritedSelection = input.parent.thread.modelSelection;
  const requestedModel = input.target?.model;
  const antigravityTarget =
    requestedModel === undefined ? undefined : antigravitySuffixedModel(provider, requestedModel);
  const model =
    antigravityTarget?.model ??
    requestedModel ??
    (instanceId === inheritedSelection.instanceId
      ? inheritedSelection.model
      : input.skipProjectEnablementFilter === true
        ? // A retry only replays its accepted command, so it resolves as before preferences.
          provider.models[0]?.slug
        : yield* instanceDefaultModel(provider));
  if (model === undefined) {
    return yield* failure(
      "model_unavailable",
      `Provider ${instanceId} has no model available for inheritance.`,
    );
  }
  const optionCatalogModel =
    requestedModel === undefined
      ? undefined
      : modelCatalogSwitchedByOptions(provider, model, input.target?.options);
  if (requestedModel !== undefined && optionCatalogModel === undefined) {
    yield* requireAdvertisedModel(provider, model);
  }
  const advertised = advertisedModel(provider, model);
  const descriptors = (advertised ?? optionCatalogModel)?.capabilities?.optionDescriptors;
  const validatedOptions = validateModelOptions(
    provider,
    model,
    input.target?.options,
    optionCatalogModel,
  );
  // A retry only replays its accepted command; options it can no longer validate must not refuse it.
  const requestedOptions = yield* input.skipAgentModeRefusal === true
    ? validatedOptions.pipe(Effect.orElseSucceed(() => undefined))
    : validatedOptions;
  if (input.skipAgentModeRefusal !== true) {
    yield* refuseAgentModePick({
      callerRuntimeMode: input.parent.thread.runtimeMode,
      picked: requestedOptions,
      descriptors: descriptors ?? [],
      held:
        instanceId === input.parent.thread.modelSelection.instanceId
          ? input.parent.thread.modelSelection.options
          : undefined,
    });
  }

  const inheritsOptions =
    instanceId === inheritedSelection.instanceId &&
    (advertised?.slug ?? model) ===
      (advertisedModel(provider, inheritedSelection.model)?.slug ?? inheritedSelection.model);
  let options = inheritsOptions
    ? knownOptions(withLegacyUltracodeEffort(descriptors, inheritedSelection.options), descriptors)
    : undefined;
  if (requestedOptions !== undefined || antigravityTarget !== undefined) {
    const selections = new Map(
      (requestedOptions?.length === 0 ? [] : (options ?? [])).map((selection) => [
        selection.id,
        selection,
      ]),
    );
    if (antigravityTarget !== undefined && requestedOptions?.length !== 0) {
      selections.set(antigravityTarget.thinking.id, antigravityTarget.thinking);
    }
    for (const selection of requestedOptions ?? []) {
      selections.set(selection.id, selection);
    }
    options = [...selections.values()];
  }
  return {
    modelSelection: { instanceId, model, ...(options === undefined ? {} : { options }) },
    supportedRuntimeModes: provider.supportedRuntimeModes,
  };
});
