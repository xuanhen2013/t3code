import {
  WorkerProfile,
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { resolveEffectiveCapabilityProfiles } from "./teamCapabilities.ts";

const decodeProfile = Schema.decodeUnknownSync(WorkerProfile);
const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const decodeSettings = Schema.decodeUnknownSync(ServerSettings);
const projectId = ProjectId.make("project-a");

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

describe("effective capability resolution", () => {
  it("does not select ready models for a disabled profile", () => {
    const resolved = resolveEffectiveCapabilityProfiles({
      profiles: {
        custom: profile({ enabled: false, primary: codexModel, fallbacks: [claudeModel] }),
      },
      settings: DEFAULT_SERVER_SETTINGS,
      projectId: null,
      providers: [codex, claude],
      threadModelSelection: codexModel,
    });
    expect(resolved.custom?.resolvedModel).toBeNull();
    expect(resolved.custom?.health).toBe("no_runnable_model");
    expect(resolved.custom?.fallbacks).toEqual([]);
  });

  it("only resolves supplied profiles and uses the thread model when no primary is specified", () => {
    const resolve = (
      profiles: Record<string, ReturnType<typeof profile>>,
      providers: ServerProvider[],
    ) =>
      resolveEffectiveCapabilityProfiles({
        profiles,
        settings: DEFAULT_SERVER_SETTINGS,
        projectId: null,
        providers,
        threadModelSelection: codexModel,
      });
    expect(resolve({}, [codex, claude])).toEqual({});
    const supplied = resolve({ reviewer: profile() }, [codex, claude]);
    expect(Object.keys(supplied)).toEqual(["reviewer"]);
    expect(supplied.reviewer?.resolvedModel).toEqual(codexModel);
    expect(supplied.reviewer?.health).toBe("ready");
    const none = resolve({ reviewer: profile() }, []);
    expect(none.reviewer?.resolvedModel).toBeNull();
    expect(none.reviewer?.health).toBe("no_runnable_model");
    expect(
      resolve({ reviewer: profile({ primary: claudeModel }) }, [codex, claude]).reviewer
        ?.resolvedModel,
    ).toEqual(claudeModel);
  });

  it("honors a project disabling an otherwise ready provider", () => {
    const settings = decodeSettings({
      providerInstances: { codex: { driver: "codex" }, claudeAgent: { driver: "claudeAgent" } },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { codex: { enabled: false } } },
      },
    });
    const resolve = (selectedProjectId: ProjectId | null) =>
      resolveEffectiveCapabilityProfiles({
        profiles: { custom: profile({ primary: codexModel, fallbacks: [claudeModel] }) },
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
    });
    const resolved = resolveEffectiveCapabilityProfiles({
      profiles: {
        custom: profile({ primary: disabled, fallbacks: [signedOut, missing, error, ready] }),
      },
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
    const resolved = resolveEffectiveCapabilityProfiles({
      profiles: { custom: profile({ primary: missing }) },
      settings: DEFAULT_SERVER_SETTINGS,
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
    const profiles = {
      readonly: restricted,
      scoped: paths,
      unrestricted: profile({ primary: codexModel }),
    };
    const resolve = (isGitRepo: boolean) =>
      resolveEffectiveCapabilityProfiles({
        profiles,
        settings: DEFAULT_SERVER_SETTINGS,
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
    const profiles = { custom: profile({ primary: model, runtimeMode: "approval-required" }) };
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
        profiles,
        settings: DEFAULT_SERVER_SETTINGS,
        projectId: null,
        providers: [candidate],
        threadModelSelection: model,
      }).custom;
      expect(resolved?.resolvedDriver).toBe(driver);
      expect(resolved?.enforcement.runtimeMode).toBe(enforcement);
    }
  });
});
