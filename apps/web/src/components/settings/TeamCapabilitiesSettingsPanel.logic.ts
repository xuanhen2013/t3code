import {
  CapabilityId,
  type CapabilityProfile,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
  type ServerProvider,
} from "@t3tools/contracts";
import {
  resolveEffectiveCapabilityProfiles,
  STOCK_CAPABILITY_PROFILES,
} from "@t3tools/client-runtime/team";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as Schema from "effect/Schema";

const isCapabilityId = Schema.is(CapabilityId);

export function canAddCapability(id: string, existing: Readonly<Record<string, unknown>>) {
  return (
    isCapabilityId(id) &&
    !Object.hasOwn(existing, id) &&
    !Object.hasOwn(STOCK_CAPABILITY_PROFILES, id)
  );
}

export function capabilityPatch(
  settings: ServerSettings,
  projectIds: readonly ProjectId[],
  id: string,
  profile: CapabilityProfile | null,
): ServerSettingsPatch {
  const capabilityProfiles = { [id]: profile };
  if (!projectIds.length) return { capabilityProfiles };
  // The server replaces sibling project settings but merges capability entries by id.
  return {
    projectSettingsOverrides: Object.fromEntries(
      projectIds.map((projectId) => [
        projectId,
        { ...settings.projectSettingsOverrides[projectId], capabilityProfiles },
      ]),
    ),
  };
}

export function previewCapabilities(
  settings: ServerSettings,
  projectId: ProjectId | null,
  providers: readonly ServerProvider[],
  isGitRepo: boolean,
  patch?: ServerSettingsPatch,
) {
  return resolveEffectiveCapabilityProfiles({
    settings: patch ? applyServerSettingsPatch(settings, patch) : settings,
    projectId,
    providers,
    threadModelSelection: null,
    isGitRepo,
  });
}
