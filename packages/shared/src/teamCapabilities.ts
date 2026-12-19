import {
  type CapabilityEnforcementTier,
  type CapabilityHealthStatus,
  type CapabilityId,
  type CapabilityProfile,
  type ModelSelection,
  type ProjectId,
  type ProviderDriverKind,
  type ServerProvider,
  type ServerSettings,
  type STOCK_CAPABILITY_IDS,
  isProviderAvailable,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts";

import { resolveProjectSettings } from "./projectSettings.ts";

const stock = (
  label: string,
  writePolicy: CapabilityProfile["writePolicy"],
  browser = false,
): CapabilityProfile => ({
  label,
  enabled: true,
  primary: null,
  fallbacks: [],
  workspace: "isolated",
  writePolicy,
  allowedPaths: [],
  tools: { browser, device: false, delegate: false },
});

export const STOCK_CAPABILITY_PROFILES = {
  research: stock("Research", "reject-changes", true),
  architect: stock("Architect", "reject-changes"),
  coder: stock("Coder", "allow"),
  tester: stock("Tester", "allow"),
  reviewer: stock("Reviewer", "reject-changes"),
} satisfies Record<(typeof STOCK_CAPABILITY_IDS)[number], CapabilityProfile>;

interface CapabilityResolutionInput {
  readonly settings: ServerSettings;
  readonly projectId: ProjectId | null;
  readonly providers: readonly ServerProvider[];
  readonly threadModelSelection: ModelSelection | null;
  readonly isGitRepo?: boolean;
}

type ModelHealth = Exclude<CapabilityHealthStatus, "fallback_active" | "no_runnable_model">;
export interface EffectiveCapabilityProfile {
  readonly profile: CapabilityProfile;
  readonly resolvedModel: ModelSelection | null;
  readonly resolvedDriver: ProviderDriverKind | null;
  readonly health: CapabilityHealthStatus;
  readonly trail: readonly { readonly selection: ModelSelection; readonly health: ModelHealth }[];
  readonly fallbacks: readonly ModelSelection[];
  readonly workspace: CapabilityProfile["workspace"];
  readonly enforcement: Readonly<
    Record<
      "tools" | "runtimeMode" | "writePolicy" | "allowedPaths" | "instructions",
      CapabilityEnforcementTier
    >
  >;
}

function providerHealth(
  provider: ServerProvider,
  settings: ServerSettings,
  projectId: ProjectId | null,
): ModelHealth {
  const configured =
    Object.hasOwn(settings.providerInstances, provider.instanceId) ||
    (projectId !== null &&
      settings.projectSettingsOverrides[projectId]?.providerInstances?.[provider.instanceId] !==
        undefined);
  if (
    !provider.enabled ||
    provider.status === "disabled" ||
    (configured && !resolveReportedProviderEnabled(settings, projectId, provider))
  ) {
    return "provider_disabled";
  }
  if (provider.auth.status === "unauthenticated") return "unauthenticated";
  if (provider.status !== "ready" || !provider.installed || !isProviderAvailable(provider))
    return "provider_error";
  return "ready";
}

function resolveEnforcement(
  provider: ServerProvider | undefined,
  workspace: CapabilityProfile["workspace"],
  mode: ServerSettings["defaultRuntimeMode"],
): EffectiveCapabilityProfile["enforcement"] {
  // Older native drivers predate advertised modes. Unknown drivers must opt in.
  const supportsMode =
    provider?.supportedRuntimeModes?.includes(mode) ??
    (provider?.driver === "codex" || provider?.driver === "claudeAgent");
  const filePolicy = workspace === "isolated" ? "post_run_audit" : "advisory_prompt";
  return {
    tools: "server_enforced",
    runtimeMode: supportsMode ? "provider_enforced" : "advisory_prompt",
    writePolicy: filePolicy,
    allowedPaths: filePolicy,
    instructions: "advisory_prompt",
  };
}

export function resolveEffectiveCapabilityProfiles({
  settings,
  projectId,
  providers,
  threadModelSelection,
  isGitRepo = true,
}: CapabilityResolutionInput): Readonly<Record<CapabilityId, EffectiveCapabilityProfile>> {
  const effective = resolveProjectSettings(settings, projectId).settings;
  const profiles = { ...STOCK_CAPABILITY_PROFILES, ...effective.capabilityProfiles };
  const catalog = new Map(
    providers.map((provider) => [
      provider.instanceId,
      { provider, health: providerHealth(provider, settings, projectId) },
    ]),
  );
  const healthOf = (selection: ModelSelection): ModelHealth => {
    const entry = catalog.get(selection.instanceId);
    if (!entry) return "model_unavailable";
    if (entry.health !== "ready") return entry.health;
    return entry.provider.models.some(
      (model) => model.slug === selection.model || model.aliases?.includes(selection.model),
    )
      ? "ready"
      : "model_unavailable";
  };
  const automatic: ModelSelection[] = [];
  for (const selection of [threadModelSelection, effective.defaultModelSelection]) {
    if (selection && healthOf(selection) === "ready") automatic.push(selection);
  }
  for (const { provider, health } of catalog.values()) {
    if (health !== "ready") continue;
    const hidden = effective.providerModelPreferences?.[provider.instanceId]?.hiddenModels;
    const visible = provider.models.filter(
      (model) => model.isCustom || !hidden?.includes(model.slug),
    );
    const model = visible.find((row) => row.isDefault) ?? visible[0];
    if (model) automatic.push({ instanceId: provider.instanceId, model: model.slug });
  }

  const resolve = (
    profile: CapabilityProfile,
    avoid?: ModelSelection | null,
  ): EffectiveCapabilityProfile => {
    const alternatives = avoid
      ? automatic.filter((model) => model.instanceId !== avoid.instanceId)
      : [];
    const primary =
      profile.primary ??
      alternatives.find((model) => model.model !== avoid?.model) ??
      alternatives[0] ??
      automatic[0];
    const candidates = primary ? [primary, ...profile.fallbacks] : profile.fallbacks;
    const trail = candidates.map((selection) => ({ selection, health: healthOf(selection) }));
    const runnable = profile.enabled ? trail.filter((entry) => entry.health === "ready") : [];
    const selected = runnable[0];
    const provider = selected && catalog.get(selected.selection.instanceId)?.provider;
    const restricted = profile.writePolicy === "reject-changes" || profile.allowedPaths.length > 0;
    const workspace = !isGitRepo ? "shared" : restricted ? "isolated" : profile.workspace;
    return {
      profile,
      resolvedModel: selected?.selection ?? null,
      resolvedDriver: provider?.driver ?? null,
      health: !selected
        ? "no_runnable_model"
        : selected === trail[0] && primary
          ? "ready"
          : "fallback_active",
      trail,
      fallbacks: runnable.slice(1).map((entry) => entry.selection),
      workspace,
      enforcement: resolveEnforcement(
        provider,
        workspace,
        profile.runtimeMode ?? effective.defaultRuntimeMode,
      ),
    };
  };

  const coder = resolve(profiles.coder);
  return Object.fromEntries(
    Object.entries(profiles).map(([id, profile]) => [
      id,
      id === "coder" ? coder : resolve(profile, id === "reviewer" ? coder.resolvedModel : null),
    ]),
  );
}
