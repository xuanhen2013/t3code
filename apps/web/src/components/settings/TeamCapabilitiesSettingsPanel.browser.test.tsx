import { RegistryContext, useAtomInitialValues } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AuthSessionState,
  type CapabilityProfile,
  type ManagedPolicySummary,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { TeamCapabilitiesSettingsPanel } from "./TeamCapabilitiesSettingsPanel";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-code" };
const signedOut = { instanceId: ProviderInstanceId.make("signedout"), model: "signed-model" };
const disabled = { instanceId: ProviderInstanceId.make("disabled"), model: "disabled-model" };
const other = { instanceId: ProviderInstanceId.make("other"), model: "other-model" };

const profile = (overrides: Partial<CapabilityProfile> = {}): CapabilityProfile => ({
  enabled: true,
  primary: null,
  fallbacks: [],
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
const providers = [
  provider("codex", codex.model),
  provider("signedout", signedOut.model, { auth: { status: "unauthenticated" } }),
  provider("disabled", disabled.model, { enabled: false, status: "disabled" }),
  provider("other", other.model),
];

function fixture(
  name: string,
  options: {
    settings?: ServerSettings;
    managedPolicy?: ManagedPolicySummary;
    canWrite?: boolean;
    projectIds?: readonly ProjectId[];
  } = {},
) {
  const environmentId = EnvironmentId.make(`capabilities-${name}`);
  const config: ServerConfig = {
    teamProtocolVersion: 1,
    environment: {
      environmentId,
      label: "Test environment",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: false },
    },
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    issues: [],
    providers,
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: options.settings ?? DEFAULT_SERVER_SETTINGS,
    ...(options.managedPolicy === undefined ? {} : { managedPolicy: options.managedPolicy }),
  };
  const session: AuthSessionState = {
    authenticated: true,
    scopes: options.canWrite === false ? [] : [AuthSettingsWriteScope],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const sessionAtom = environmentSession.sessionStateAtom(environmentId);
  function SeededPanel() {
    useAtomInitialValues([
      Atom.initialValue(configAtom, config),
      Atom.initialValue(sessionAtom, AsyncResult.success(session)),
    ]);
    return (
      <TeamCapabilitiesSettingsPanel
        environmentId={environmentId}
        projectIds={options.projectIds ?? []}
        workspaceRoot={null}
      />
    );
  }
  const ui = (
    <RegistryContext.Provider value={appAtomRegistry}>
      <SeededPanel />
    </RegistryContext.Provider>
  );
  const settings = () => appAtomRegistry.get(configAtom)!.settings;
  return { environmentId, configAtom, ui, settings };
}

function interceptWrites() {
  return vi
    .spyOn(serverEnvironment.updateSettings, "run")
    .mockImplementation((registry, request) => {
      const atom = serverEnvironment.configValueAtom(request.environmentId);
      const current = registry.get(atom)!;
      const settings = applyServerSettingsPatch(current.settings, request.input.patch);
      registry
        .getNodes()
        .get(atom)!
        .setInitialValue({ ...current, settings });
      return Effect.succeed(settings);
    });
}

async function choose(label: string, option: string) {
  await page.getByRole("combobox", { name: label, exact: true }).click();
  await page.getByRole("option", { name: option, exact: true }).click();
}

function policyLine(label: string) {
  return page.getByText(label, { exact: true }).element().parentElement?.textContent;
}

describe("team capability settings", () => {
  it("can reset an unavailable primary model to Auto and save it", async () => {
    const test = fixture("unlisted", {
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        capabilityProfiles: { coder: profile({ primary: { ...codex, model: "retired" } }) },
      }),
    });
    using writes = interceptWrites();
    await using screen = await render(test.ui);
    await screen.getByRole("button", { name: /^Coder/ }).click();
    const primary = screen.getByRole("combobox", { name: "Primary model" });
    await expect.element(primary).toHaveTextContent("codex / retired");
    await primary.click();
    await expect.element(page.getByRole("option", { name: "codex / retired" })).toBeDisabled();
    await page.getByRole("option", { name: "Auto", exact: true }).click();
    await expect.element(primary).toHaveTextContent("Auto");
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(writes).toHaveBeenCalledOnce();
    expect(test.settings().capabilityProfiles.coder?.primary).toBeNull();
  });

  it("updates the unsaved preview for Auto, unhealthy providers, fallbacks, and enforcement", async () => {
    const test = fixture("preview", {
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, { defaultModelSelection: codex }),
    });
    using writes = interceptWrites();
    await using screen = await render(test.ui);
    await screen.getByRole("button", { name: /^Coder/ }).click();
    await expect
      .element(screen.getByRole("combobox", { name: "Primary model" }))
      .toHaveTextContent("Auto");
    await expect.element(screen.getByText("codex / gpt-code", { exact: true })).toBeVisible();
    expect(policyLine("Runtime mode")).toContain("Provider enforced");

    await choose("Primary model", "signedout / signed-model");
    await expect.element(screen.getByText("Signed out", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByRole("link", { name: "Open provider settings" }))
      .toBeVisible();
    await choose("Add fallback", "other / other-model");
    await expect.element(screen.getByText("Using fallback", { exact: true })).toBeVisible();
    expect(policyLine("Runtime mode")).toContain("Advisory only");

    await choose("Add fallback", "codex / gpt-code");
    await screen.getByRole("button", { name: "Move up" }).nth(1).click();
    const fallbacks = screen.getByRole("combobox", { name: "Fallback model" });
    await expect.element(fallbacks.first()).toHaveTextContent("codex / gpt-code");
    expect(policyLine("Runtime mode")).toContain("Provider enforced");
    await screen.getByRole("button", { name: "Remove fallback" }).first().click();
    await expect.element(fallbacks.first()).toHaveTextContent("other / other-model");
    expect(policyLine("Runtime mode")).toContain("Advisory only");

    await choose("Primary model", "disabled / disabled-model");
    await expect.element(screen.getByText("Provider disabled", { exact: true })).toBeVisible();
    await choose("Primary model", "Auto");
    await expect
      .element(screen.getByRole("link", { name: "Open provider settings" }))
      .not.toBeInTheDocument();
    expect(policyLine("Runtime mode")).toContain("Provider enforced");

    await screen.getByRole("checkbox", { name: "Isolated worktree" }).click();
    await expect.element(screen.getByText("codex · Shared workspace")).toBeVisible();
    expect(policyLine("Allowed paths")).toContain("Advisory only");
    await screen.getByRole("checkbox", { name: "Reject changes" }).click();
    await expect.element(screen.getByText("codex · Isolated worktree")).toBeVisible();
    expect(policyLine("Allowed paths")).toContain("Post-run audit");
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Allowed paths, one per line" }),
      "src/**",
    );
    await screen.getByRole("checkbox", { name: "Reject changes" }).click();
    await expect.element(screen.getByText("codex · Isolated worktree")).toBeVisible();
    expect(writes).not.toHaveBeenCalled();
  });

  it("validates IDs and creates, edits, and deletes a custom capability", async () => {
    const test = fixture("custom");
    using writes = interceptWrites();
    await using screen = await render(test.ui);
    await screen.getByRole("button", { name: "Add capability" }).click();
    const id = screen.getByRole("textbox", { name: /^Capability ID/ });
    const save = screen.getByRole("button", { name: "Save", exact: true });
    await expect.element(save).toBeDisabled();
    for (const invalid of ["A-b", "coder", "a"]) {
      await userEvent.fill(id, invalid);
      await expect.element(id).toHaveAttribute("aria-invalid", "true");
      await expect.element(save).toBeDisabled();
    }
    await userEvent.fill(id, "triage-team");
    await expect.element(save).toBeEnabled();
    await userEvent.fill(screen.getByRole("textbox", { name: "Label", exact: true }), "Triage");
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Instructions", exact: true }),
      "Check failures",
    );
    await save.click();
    await expect.element(screen.getByRole("button", { name: /^Triage/ })).toBeVisible();
    expect(test.settings().capabilityProfiles["triage-team"]).toMatchObject({
      label: "Triage",
      instructions: "Check failures",
    });

    await screen.getByRole("button", { name: "Add capability" }).click();
    const duplicate = screen.getByRole("textbox", { name: /^Capability ID/ });
    await userEvent.fill(duplicate, "triage-team");
    await expect.element(duplicate).toHaveAttribute("aria-invalid", "true");
    await expect.element(screen.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await screen.getByRole("button", { name: "Cancel", exact: true }).click();

    await screen.getByRole("button", { name: /^Triage/ }).click();
    await screen.getByRole("switch", { name: "Enabled" }).click();
    await expect.element(screen.getByText("Disabled", { exact: true })).toBeVisible();
    await userEvent.fill(
      screen.getByRole("textbox", { name: "Label", exact: true }),
      "Incident triage",
    );
    await screen.getByRole("button", { name: "Save", exact: true }).click();
    expect(test.settings().capabilityProfiles["triage-team"]).toMatchObject({
      label: "Incident triage",
      enabled: false,
    });
    await expect.element(screen.getByText("Disabled", { exact: true })).toBeVisible();
    await screen.getByRole("button", { name: "Delete", exact: true }).click();
    expect(test.settings().capabilityProfiles).not.toHaveProperty("triage-team");
    expect(writes).toHaveBeenCalledTimes(3);
    await expect
      .element(screen.getByRole("button", { name: /^Incident triage/ }))
      .not.toBeInTheDocument();
  });

  it("resets project overrides to the environment profile without erasing sibling settings", async () => {
    const environment = profile({ label: "Environment coder" });
    const project = profile({ label: "Project coder" });
    const sibling = profile({ label: "Project tester" });
    const test = fixture("project", {
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        capabilityProfiles: { coder: environment },
        projectSettingsOverrides: {
          [projectA]: {
            defaultAutoPull: true,
            capabilityProfiles: { coder: project, tester: sibling },
          },
          [projectB]: { defaultAutoPull: false, capabilityProfiles: { coder: project } },
        },
      }),
      projectIds: [projectA, projectB],
    });
    using writes = interceptWrites();
    await using screen = await render(test.ui);
    await expect.element(screen.getByRole("button", { name: /^Project coder/ })).toBeVisible();
    await screen.getByRole("button", { name: "Reset to environment default" }).first().click();
    await expect.element(screen.getByRole("button", { name: /^Environment coder/ })).toBeVisible();
    expect(test.settings().projectSettingsOverrides[projectA]).toMatchObject({
      defaultAutoPull: true,
      capabilityProfiles: { tester: sibling },
    });
    expect(
      test.settings().projectSettingsOverrides[projectA]?.capabilityProfiles,
    ).not.toHaveProperty("coder");
    expect(test.settings().projectSettingsOverrides[projectB]?.defaultAutoPull).toBe(false);
    expect(writes).toHaveBeenCalledOnce();
    expect(
      test.settings().projectSettingsOverrides[projectB]?.capabilityProfiles?.coder,
    ).toBeUndefined();
  });

  it("keeps settings read-only when the session lacks write permission", async () => {
    const test = fixture("read-only", {
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        capabilityProfiles: { coder: profile() },
      }),
      canWrite: false,
    });
    using writes = interceptWrites();
    await using screen = await render(test.ui);
    await expect
      .element(screen.getByText("You do not have permission to change these settings."))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Add capability" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Reset", exact: true })).toBeDisabled();
    await screen.getByRole("button", { name: /^coder/i }).click();
    await expect.element(screen.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    await expect
      .element(screen.getByRole("textbox", { name: "Label", exact: true }))
      .toBeDisabled();
    expect(writes).not.toHaveBeenCalled();
  });

  it.each([
    { name: "environment", projectIds: [], locked: "capabilityProfiles.coder" },
    {
      name: "another selected project",
      projectIds: [projectA, projectB],
      locked: `projectSettingsOverrides.${projectB}.capabilityProfiles.coder`,
    },
  ])("blocks edits and resets managed by $name", async ({ name, projectIds, locked }) => {
    const test = fixture(`managed-${name.replaceAll(" ", "-")}`, {
      settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
        capabilityProfiles: { coder: profile({ label: "Locked coder" }) },
        projectSettingsOverrides: {
          [projectB]: { capabilityProfiles: { coder: profile({ label: "Project coder" }) } },
        },
      }),
      managedPolicy: { organization: "Example Corp", lockedSettings: [locked] },
      projectIds,
    });
    using writes = interceptWrites();
    await using screen = await render(test.ui);
    await expect.element(screen.getByText("Managed", { exact: true })).toBeVisible();
    const reset = projectIds.length ? "Reset to environment default" : "Reset";
    await expect.element(screen.getByRole("button", { name: reset, exact: true })).toBeDisabled();
    await screen.getByRole("button", { name: /^Locked coder/ }).click();
    await expect.element(screen.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
    expect(writes).not.toHaveBeenCalled();
  });
});
