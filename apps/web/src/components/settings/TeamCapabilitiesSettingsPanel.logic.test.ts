import {
  type CapabilityProfile,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ProviderDriverKind,
  type ServerProvider,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { describe, expect, it } from "vite-plus/test";

import {
  canAddCapability,
  capabilityPatch,
  previewCapabilities,
} from "./TeamCapabilitiesSettingsPanel.logic";
import { filterAvailableSettingsSearchItems, searchSettings } from "./settingsSearch";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-code" };
const other = { instanceId: ProviderInstanceId.make("other"), model: "other-model" };
const profile = (overrides: Partial<CapabilityProfile> = {}): CapabilityProfile => ({
  enabled: true,
  fallbacks: [],
  primary: null,
  workspace: "shared",
  writePolicy: "allow",
  allowedPaths: [],
  tools: { browser: false, device: false, delegate: false },
  ...overrides,
});
const provider = (
  id: string,
  model: string,
  overrides: Partial<ServerProvider> = {},
): ServerProvider => ({
  instanceId: ProviderInstanceId.make(id),
  driver: ProviderDriverKind.make(id === "codex" ? "codex" : "other"),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
  ...overrides,
});

describe("team capability settings", () => {
  it("accepts unique capability IDs without allowing stock IDs or malformed slugs", () => {
    const existing = { custom_one: {} };
    for (const value of ["ab", "1-a_b", "a".repeat(32)]) {
      expect(canAddCapability(value, existing), value).toBe(true);
    }
    for (const value of [
      "",
      "a",
      "a".repeat(33),
      "A-b",
      "-bad",
      "two words",
      "custom_one",
      "coder",
    ]) {
      expect(canAddCapability(value, existing), value).toBe(false);
    }
  });

  it("makes team settings searchable only when team and provider settings are available", () => {
    const available = (hasProviderSettingsEnvironment: boolean, hasTeamEnvironment = true) =>
      filterAvailableSettingsSearchItems({
        hasCloudPublicConfig: false,
        hasEnvironment: true,
        hasProviderSettingsEnvironment,
        hasTeamEnvironment,
        canManageLocalBackend: false,
        isWslSettingsRowVisible: false,
        hasThreadAutoSettlement: false,
      });
    expect(searchSettings("team capabilities", available(true))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "team-capabilities",
          to: "/settings/capabilities",
          scope: "project-defaults",
        }),
      ]),
    );
    expect(searchSettings("capability fallback chain", available(true))).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: "capability-fallback-chain",
          to: "/settings/capabilities",
          targetId: "team-capabilities",
        }),
      ]),
    );
    expect(
      searchSettings("team capabilities", available(false)).map((item) => item.id),
    ).not.toContain("team-capabilities");
    const unavailableTeamIds = available(true, false).map((item) => item.id);
    expect(unavailableTeamIds).not.toContain("team-capabilities");
    expect(unavailableTeamIds).not.toContain("capability-fallback-chain");
  });

  it("updates and resets each project's capability while preserving sibling overrides", () => {
    const environment = profile({ label: "Environment coder" });
    const project = profile({ label: "Project coder" });
    const sibling = profile({ label: "Keep tester" });
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      capabilityProfiles: { coder: environment },
      projectSettingsOverrides: {
        [projectA]: {
          defaultAutoPull: true,
          capabilityProfiles: { coder: project, tester: sibling },
        },
        [projectB]: { defaultAutoPull: false, capabilityProfiles: { coder: project } },
      },
    });
    const replacement = profile({ label: "Edited" });
    const patch = capabilityPatch(settings, [projectA, projectB], "coder", replacement);
    const updated = applyServerSettingsPatch(settings, patch);
    expect(updated.projectSettingsOverrides[projectA]).toMatchObject({
      defaultAutoPull: true,
      capabilityProfiles: { coder: replacement, tester: sibling },
    });
    expect(updated.projectSettingsOverrides[projectB]).toMatchObject({
      defaultAutoPull: false,
      capabilityProfiles: { coder: replacement },
    });
    expect(updated.capabilityProfiles.coder).toEqual(environment);

    const reset = applyServerSettingsPatch(
      updated,
      capabilityPatch(updated, [projectA, projectB], "coder", null),
    );
    expect(reset.projectSettingsOverrides[projectA]).toMatchObject({
      defaultAutoPull: true,
      capabilityProfiles: { tester: sibling },
    });
    expect(reset.projectSettingsOverrides[projectA]?.capabilityProfiles).not.toHaveProperty(
      "coder",
    );
    expect(reset.projectSettingsOverrides[projectB]?.defaultAutoPull).toBe(false);
    expect(previewCapabilities(reset, projectA, [], true).coder?.profile).toEqual(environment);
  });

  it("previews unsaved Auto and fallback selections with their enforcement", () => {
    const providers = [provider("codex", codex.model), provider("other", other.model)];
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      defaultModelSelection: codex,
      providerInstances: {
        [other.instanceId]: { driver: ProviderDriverKind.make("other"), enabled: true },
      },
      projectSettingsOverrides: { [projectA]: { defaultModelSelection: other } },
    });
    const auto = previewCapabilities(settings, null, providers, true).coder;
    expect(auto?.resolvedModel).toEqual(codex);
    expect(auto?.health).toBe("ready");
    expect(previewCapabilities(settings, projectA, providers, true).coder?.resolvedModel).toEqual(
      other,
    );

    const draft = profile({
      primary: codex,
      fallbacks: [other],
      writePolicy: "reject-changes",
    });
    const disabled = provider("codex", codex.model, { status: "disabled", enabled: false });
    const preview = previewCapabilities(
      settings,
      null,
      [disabled, providers[1]!],
      true,
      capabilityPatch(settings, [], "custom", draft),
    ).custom;
    expect(preview?.health).toBe("fallback_active");
    expect(preview?.resolvedModel).toEqual(other);
    expect(preview?.trail.map((entry) => entry.health)).toEqual(["provider_disabled", "ready"]);
    expect(preview?.workspace).toBe("isolated");
    expect(preview?.enforcement).toMatchObject({
      tools: "server_enforced",
      runtimeMode: "advisory_prompt",
      writePolicy: "post_run_audit",
      allowedPaths: "post_run_audit",
    });
    const nonGit = previewCapabilities(
      settings,
      null,
      [disabled, providers[1]!],
      false,
      capabilityPatch(settings, [], "custom", draft),
    ).custom;
    expect(nonGit?.workspace).toBe("shared");
    expect(nonGit?.enforcement.allowedPaths).toBe("advisory_prompt");
    expect(settings.capabilityProfiles).not.toHaveProperty("custom");
  });
});
