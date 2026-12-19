import {
  CapabilityProfile,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { clearProjectSettingsOverrides, resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import {
  resolveEffectiveCapabilityProfiles,
  STOCK_CAPABILITY_PROFILES,
} from "./teamCapabilities.ts";

const decodeProfile = Schema.decodeUnknownSync(CapabilityProfile);
const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const projectId = ProjectId.make("project-a");
const otherProjectId = ProjectId.make("project-b");

const selection = (instanceId: string, model: string) => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});
const codexModel = selection("codex", "gpt-coder");
const claudeModel = selection("claudeAgent", "claude-reviewer");

function profile(overrides: Record<string, unknown> = {}) {
  return decodeProfile({
    primary: null,
    workspace: "shared",
    writePolicy: "allow",
    allowedPaths: [],
    tools: { browser: false, device: false, delegate: false },
    ...overrides,
  });
}

function provider(
  instanceId: string,
  driver: string,
  models: string[],
  overrides: Record<string, unknown> = {},
) {
  return decodeProvider({
    instanceId,
    driver,
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-12-01T00:00:00.000Z",
    models: models.map((slug) => ({ slug, name: slug, isCustom: false, capabilities: null })),
    slashCommands: [],
    skills: [],
    ...overrides,
  });
}

const codex = provider("codex", "codex", [codexModel.model]);
const claude = provider("claudeAgent", "claudeAgent", [claudeModel.model]);

describe("capability profile settings", () => {
  it("replaces a profile as a unit and retains unrelated IDs", () => {
    const first = profile({
      label: "Initial",
      primary: codexModel,
      instructions: "Old private instructions",
      tools: { browser: true, device: true, delegate: false },
    });
    const replacement = profile({ label: "Replacement", primary: claudeModel });
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      capabilityProfiles: { coder: first, custom: profile({ label: "Keep" }) },
    });
    const updated = applyServerSettingsPatch(settings, {
      capabilityProfiles: { coder: replacement },
    });
    expect(updated.capabilityProfiles.coder).toEqual(replacement);
    expect(updated.capabilityProfiles.coder).not.toHaveProperty("instructions");
    expect(updated.capabilityProfiles.coder?.tools).toEqual({
      browser: false,
      device: false,
      delegate: false,
    });
    expect(updated.capabilityProfiles.custom?.label).toBe("Keep");

    const reset = applyServerSettingsPatch(updated, { capabilityProfiles: { coder: null } });
    expect(reset.capabilityProfiles).not.toHaveProperty("coder");
    expect(reset.capabilityProfiles.custom?.label).toBe("Keep");
    expect(
      resolveEffectiveCapabilityProfiles({
        settings: reset,
        projectId: null,
        providers: [codex],
        threadModelSelection: codexModel,
      }).coder?.profile,
    ).toEqual(STOCK_CAPABILITY_PROFILES.coder);
  });

  it("merges sparse project IDs and resets one to inherit without losing another", () => {
    const environment = profile({ label: "Environment", instructions: "environment only" });
    const project = profile({ label: "Project", instructions: "project only" });
    const initial = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      capabilityProfiles: { coder: environment, tester: profile({ label: "Environment tester" }) },
      projectSettingsOverrides: {
        [projectId]: {
          capabilityProfiles: { coder: project, tester: profile({ label: "Project tester" }) },
        },
      },
    });
    const effective = resolveProjectSettings(initial, projectId).settings.capabilityProfiles;
    expect(effective.coder).toEqual(project);
    expect(effective.coder?.instructions).toBe("project only");
    expect(
      resolveProjectSettings(initial, otherProjectId).settings.capabilityProfiles.coder,
    ).toEqual(environment);
    const olderClientUpdate = applyServerSettingsPatch(initial, {
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(
      resolveProjectSettings(olderClientUpdate, projectId).settings.capabilityProfiles.coder,
    ).toEqual(project);
    expect(
      resolveProjectSettings(olderClientUpdate, projectId).settings.capabilityProfiles.tester
        ?.label,
    ).toBe("Project tester");

    const cleared = applyServerSettingsPatch(olderClientUpdate, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(olderClientUpdate, projectId, [
          "capabilityProfiles",
        ]),
      },
    });
    expect(cleared.projectSettingsOverrides[projectId]).toEqual({ defaultAutoPull: true });
    expect(resolveProjectSettings(cleared, projectId).settings.capabilityProfiles).toEqual({
      coder: environment,
      tester: initial.capabilityProfiles.tester,
    });

    const replaced = applyServerSettingsPatch(initial, {
      projectSettingsOverrides: {
        [projectId]: { capabilityProfiles: { coder: profile({ label: "Project replacement" }) } },
      },
    });
    const replacedProfile = resolveProjectSettings(replaced, projectId).settings.capabilityProfiles
      .coder;
    expect(replacedProfile?.label).toBe("Project replacement");
    expect(replacedProfile).not.toHaveProperty("instructions");

    const reset = applyServerSettingsPatch(replaced, {
      capabilityProfiles: { research: profile({ label: "Added later" }) },
      projectSettingsOverrides: { [projectId]: { capabilityProfiles: { coder: null } } },
    });
    const inherited = resolveProjectSettings(reset, projectId).settings.capabilityProfiles;
    expect(inherited.coder).toEqual(environment);
    expect(inherited.tester?.label).toBe("Project tester");
    expect(inherited.research?.label).toBe("Added later");
  });
});

describe("effective capability resolution", () => {
  it("does not select ready models for a disabled profile", () => {
    const settings = decodeSettings({
      capabilityProfiles: {
        custom: profile({ enabled: false, primary: codexModel, fallbacks: [claudeModel] }),
      },
    });
    const resolved = resolveEffectiveCapabilityProfiles({
      settings,
      projectId: null,
      providers: [codex, claude],
      threadModelSelection: codexModel,
    });
    expect(resolved.custom?.resolvedModel).toBeNull();
    expect(resolved.custom?.health).toBe("no_runnable_model");
    expect(resolved.custom?.fallbacks).toEqual([]);
    expect(resolved.coder?.resolvedModel).toEqual(codexModel);
  });

  it("works without configuration and prefers a distinct ready reviewer", () => {
    expect(new Set(Object.keys(STOCK_CAPABILITY_PROFILES))).toEqual(
      new Set(["research", "architect", "coder", "tester", "reviewer"]),
    );
    const resolved = resolveEffectiveCapabilityProfiles({
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      providers: [codex, claude],
      threadModelSelection: codexModel,
    });
    expect(resolved.coder?.resolvedModel).toEqual(codexModel);
    expect(resolved.coder?.health).toBe("ready");
    expect(resolved.reviewer?.health).toBe("ready");
    expect(resolved.reviewer?.resolvedModel?.instanceId).not.toBe(
      resolved.coder?.resolvedModel?.instanceId,
    );

    const one = resolveEffectiveCapabilityProfiles({
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      providers: [codex],
      threadModelSelection: codexModel,
    });
    expect(one.reviewer?.resolvedModel).toEqual(codexModel);

    const none = resolveEffectiveCapabilityProfiles({
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      providers: [],
      threadModelSelection: null,
    });
    expect(none.coder?.resolvedModel).toBeNull();
    expect(none.coder?.health).toBe("no_runnable_model");

    const explicit = resolveEffectiveCapabilityProfiles({
      settings: decodeSettings({
        capabilityProfiles: { reviewer: profile({ primary: codexModel }) },
      }),
      projectId: null,
      providers: [codex, claude],
      threadModelSelection: codexModel,
    });
    expect(explicit.reviewer?.resolvedModel).toEqual(codexModel);
  });

  it("honors a project disabling an otherwise ready provider", () => {
    const settings = decodeSettings({
      providerInstances: { codex: { driver: "codex" }, claudeAgent: { driver: "claudeAgent" } },
      capabilityProfiles: { custom: profile({ primary: codexModel, fallbacks: [claudeModel] }) },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { codex: { enabled: false } } },
      },
    });
    const resolve = (selectedProjectId: ProjectId | null) =>
      resolveEffectiveCapabilityProfiles({
        settings,
        projectId: selectedProjectId,
        providers: [codex, claude],
        threadModelSelection: codexModel,
      }).custom;
    expect(resolve(null)?.resolvedModel).toEqual(codexModel);
    expect(resolve(projectId)?.resolvedModel).toEqual(claudeModel);
    expect(resolve(projectId)?.health).toBe("fallback_active");
    expect(resolve(projectId)?.trail[0]).toEqual({
      selection: codexModel,
      health: "provider_disabled",
    });
  });

  it("traces unavailable models before using an explicit fallback", () => {
    const disabled = selection("codex-disabled", "disabled-model");
    const signedOut = selection("codex-signedout", "signedout-model");
    const missing = selection("codex-missing", "removed-model");
    const error = selection("codex-error", "error-model");
    const ready = selection("codex-ready", "ready-model");
    const providers = [
      provider(disabled.instanceId, "codex", [disabled.model], {
        enabled: false,
        status: "disabled",
      }),
      provider(signedOut.instanceId, "codex", [signedOut.model], {
        auth: { status: "unauthenticated" },
      }),
      provider(missing.instanceId, "codex", ["different-model"]),
      provider(error.instanceId, "codex", [error.model], { status: "error" }),
      provider(ready.instanceId, "codex", [ready.model]),
    ];
    const settings = decodeSettings({
      providerInstances: {
        [disabled.instanceId]: { driver: "codex", enabled: false },
        [signedOut.instanceId]: { driver: "codex" },
        [missing.instanceId]: { driver: "codex" },
        [error.instanceId]: { driver: "codex" },
        [ready.instanceId]: { driver: "codex" },
      },
      capabilityProfiles: {
        custom: profile({ primary: disabled, fallbacks: [signedOut, missing, error, ready] }),
      },
    });
    const resolved = resolveEffectiveCapabilityProfiles({
      settings,
      projectId: null,
      providers,
      threadModelSelection: ready,
    }).custom;
    expect(resolved?.resolvedModel).toEqual(ready);
    expect(resolved?.health).toBe("fallback_active");
    expect(resolved?.trail).toEqual([
      { selection: disabled, health: "provider_disabled" },
      { selection: signedOut, health: "unauthenticated" },
      { selection: missing, health: "model_unavailable" },
      { selection: error, health: "provider_error" },
      { selection: ready, health: "ready" },
    ]);
  });

  it("reports no runnable model instead of silently selecting an unconfigured fallback", () => {
    const missing = selection("codex", "removed-model");
    const settings = decodeSettings({
      capabilityProfiles: { custom: profile({ primary: missing }) },
    });
    const resolved = resolveEffectiveCapabilityProfiles({
      settings,
      projectId: null,
      providers: [codex],
      threadModelSelection: codexModel,
    }).custom;
    expect(resolved?.resolvedModel).toBeNull();
    expect(resolved?.health).toBe("no_runnable_model");
    expect(resolved?.trail).toContainEqual({ selection: missing, health: "model_unavailable" });
  });

  it("forces restricted Git workers into isolation and reports enforcement by workspace", () => {
    const restricted = profile({ primary: codexModel, writePolicy: "reject-changes" });
    const paths = profile({ primary: codexModel, allowedPaths: ["src/**"] });
    const settings = decodeSettings({
      capabilityProfiles: {
        readonly: restricted,
        scoped: paths,
        unrestricted: profile({ primary: codexModel }),
      },
    });
    const resolve = (isGitRepo: boolean) =>
      resolveEffectiveCapabilityProfiles({
        settings,
        projectId: null,
        providers: [codex],
        threadModelSelection: codexModel,
        isGitRepo,
      });
    const git = resolve(true);
    const nonGit = resolve(false);
    expect(git.readonly?.workspace).toBe("isolated");
    expect(git.scoped?.workspace).toBe("isolated");
    expect(git.unrestricted?.workspace).toBe("shared");
    expect(nonGit.readonly?.workspace).toBe("shared");
    expect(nonGit.scoped?.workspace).toBe("shared");
    expect(git.readonly?.enforcement.tools).toBe("server_enforced");
    expect(git.scoped?.enforcement.allowedPaths).toBe("post_run_audit");
    expect(nonGit.scoped?.enforcement.allowedPaths).toBe("advisory_prompt");
    expect(git.readonly?.enforcement.runtimeMode).toBe("provider_enforced");
  });

  it("reports runtime enforcement for the selected driver and advertised mode", () => {
    const model = selection("candidate", "candidate-model");
    const settings = decodeSettings({
      capabilityProfiles: {
        custom: profile({ primary: model, runtimeMode: "approval-required" }),
      },
    });
    const cases = [
      { driver: "codex", modes: undefined, enforcement: "provider_enforced" },
      { driver: "future", modes: undefined, enforcement: "advisory_prompt" },
      { driver: "future", modes: ["approval-required"], enforcement: "provider_enforced" },
      { driver: "future", modes: ["auto"], enforcement: "advisory_prompt" },
      { driver: "codex", modes: ["auto"], enforcement: "advisory_prompt" },
    ];
    for (const { driver, modes, enforcement } of cases) {
      const candidate = provider(
        model.instanceId,
        driver,
        [model.model],
        modes === undefined ? {} : { supportedRuntimeModes: modes },
      );
      const resolved = resolveEffectiveCapabilityProfiles({
        settings,
        projectId: null,
        providers: [candidate],
        threadModelSelection: model,
      }).custom;
      expect(resolved?.resolvedDriver).toBe(driver);
      expect(resolved?.enforcement.runtimeMode).toBe(enforcement);
    }
  });
});
