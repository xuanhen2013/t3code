import { RegistryContext, useAtomInitialValues } from "@effect/atom-react";
import { PrimaryConnectionTarget } from "@t3tools/client-runtime/connection";
import {
  AuthSettingsWriteScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type AuthSessionState,
  type ServerConfig,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { environmentCatalog } from "../../connection/catalog";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { OrchestrationSettingsPanel } from "./OrchestrationSettingsPanel";

const projectA = ProjectId.make("orchestration-project-a");
const projectB = ProjectId.make("orchestration-project-b");
const codex = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const claude = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
const gemini = { instanceId: ProviderInstanceId.make("antigravity_ios"), model: "gemini-4-carbon" };
const buildOnly = { instanceId: ProviderInstanceId.make("pi"), model: "build-model" };
const provider = (selection: typeof codex, driver: string): ServerProvider => ({
  instanceId: selection.instanceId,
  driver: ProviderDriverKind.make(driver),
  enabled: true,
  installed: true,
  version: null,
  status: "ready",
  auth: { status: "authenticated" },
  checkedAt: "2026-12-01T00:00:00.000Z",
  models: [{ slug: selection.model, name: selection.model, isCustom: false, capabilities: null }],
  slashCommands: [],
  skills: [],
});

function fixture(
  name: string,
  options: {
    settings?: ServerSettings;
    projectIds?: readonly ProjectId[];
    canWrite?: boolean;
  } = {},
) {
  const environmentId = EnvironmentId.make(`orchestration-settings-${name}`);
  const auth = {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  } as const;
  const config: ServerConfig = {
    workbenchProtocolVersion: 1,
    environment: {
      environmentId,
      label: "Test environment",
      platform: { os: "linux", arch: "x64" },
      serverVersion: "1.0.0",
      capabilities: { repositoryIdentity: false },
    },
    auth,
    cwd: "/workspace",
    keybindingsConfigPath: "/workspace/keybindings.json",
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    issues: [],
    providers: [
      provider(codex, "codex"),
      provider(claude, "claudeAgent"),
      provider(gemini, "antigravity"),
      provider(buildOnly, "pi"),
    ],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: options.settings ?? DEFAULT_SERVER_SETTINGS,
  };
  const session: AuthSessionState = {
    authenticated: true,
    scopes: options.canWrite === false ? [] : [AuthSettingsWriteScope],
    auth,
  };
  const configAtom = serverEnvironment.configValueAtom(environmentId);
  const target = new PrimaryConnectionTarget({
    environmentId,
    label: "Test environment",
    httpBaseUrl: window.location.origin,
    wsBaseUrl: window.location.origin.replace(/^http/, "ws"),
  });
  const catalog = {
    isReady: true,
    entries: new Map([[environmentId, { target, enabled: true, profile: Option.none() }]]),
  };
  appAtomRegistry.get(environmentCatalog.catalogAtom);
  appAtomRegistry
    .getNodes()
    .get(environmentCatalog.catalogAtom)!
    .setInitialValue(AsyncResult.success(catalog));
  function Seeded() {
    useAtomInitialValues([
      Atom.initialValue(configAtom, config),
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
    ]);
    return (
      <OrchestrationSettingsPanel
        environmentId={environmentId}
        projectIds={options.projectIds ?? []}
      />
    );
  }
  return {
    environmentId,
    ui: (
      <RegistryContext value={appAtomRegistry}>
        <Seeded />
      </RegistryContext>
    ),
    settings: () => appAtomRegistry.get(configAtom)!.settings,
  };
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
  await page.getByRole("option", { name: option, exact: false }).click();
}

describe("orchestration settings", () => {
  it("offers all enabled models for execution and only read-only models for Council and Probe", async () => {
    const test = fixture("model-pools");
    await using screen = await render(test.ui);
    using _writes = interceptWrites();
    await expect.element(screen.getByText("google", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("openai", { exact: true })).toBeVisible();
    await choose("Execute", buildOnly.model);
    await vi.waitFor(() =>
      expect(test.settings().workbenchPreferences.models.execute).toEqual(buildOnly),
    );
    for (const [slot, label] of [
      ["challenge", "Challenge and audit"],
      ["explore", "Explore"],
    ] as const) {
      await page.getByRole("combobox", { name: label, exact: true }).click();
      await expect.element(page.getByRole("option", { name: /gpt-5.4/ })).toBeVisible();
      await expect.element(page.getByRole("option", { name: /claude-sonnet/ })).toBeVisible();
      await expect
        .element(page.getByRole("option", { name: /build-model/ }))
        .not.toBeInTheDocument();
      await page.getByRole("option", { name: /gemini-4-carbon/ }).click();
      await vi.waitFor(() =>
        expect(test.settings().workbenchPreferences.models[slot]).toEqual(gemini),
      );
    }
  });

  it("saves all three model slots, diversity, and working conventions on the environment", async () => {
    const test = fixture("environment");
    await using screen = await render(test.ui);
    using writes = interceptWrites();
    for (const label of ["Execute", "Challenge and audit", "Explore"]) {
      await expect.element(screen.getByRole("combobox", { name: label })).toBeVisible();
    }
    await expect.element(screen.getByText(/Ready publishers/)).toBeVisible();
    await choose("Execute", codex.model);
    await vi.waitFor(() =>
      expect(test.settings().workbenchPreferences.models.execute).toEqual(codex),
    );
    await choose("Challenge and audit", claude.model);
    await vi.waitFor(() =>
      expect(test.settings().workbenchPreferences.models.challenge).toEqual(claude),
    );
    await choose("Explore", codex.model);
    await vi.waitFor(() =>
      expect(test.settings().workbenchPreferences.models.explore).toEqual(codex),
    );
    await screen.getByRole("button", { name: "Require", exact: true }).click();
    await vi.waitFor(() => expect(test.settings().workbenchPreferences.diversity).toBe("require"));
    const habits = screen.getByRole("textbox", { name: "Working conventions" });
    await habits.fill("Keep changes small");
    await userEvent.keyboard("{Enter}");
    await vi.waitFor(() =>
      expect(test.settings().workbenchPreferences.habits).toBe("Keep changes small"),
    );
    expect(writes).toHaveBeenCalledTimes(5);
  });

  it("overrides a project model without changing inherited slots or sibling settings", async () => {
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      workbenchPreferences: {
        models: { execute: codex, challenge: null, explore: null },
        habits: "Environment habit",
        diversity: "prefer",
      },
      projectSettingsOverrides: {
        [projectA]: {
          defaultAutoPull: true,
          workbenchPreferences: { models: { challenge: claude } },
        },
        [projectB]: { defaultAutoPull: false },
      },
    });
    const test = fixture("project", { settings, projectIds: [projectA] });
    await using screen = await render(test.ui);
    using writes = interceptWrites();
    await expect
      .element(screen.getByRole("combobox", { name: "Execute" }))
      .toHaveTextContent(codex.model);
    await expect
      .element(screen.getByRole("combobox", { name: "Challenge and audit" }))
      .toHaveTextContent(claude.model);
    await choose("Explore", claude.model);
    await vi.waitFor(() =>
      expect(
        test.settings().projectSettingsOverrides[projectA]?.workbenchPreferences?.models?.explore,
      ).toEqual(claude),
    );
    expect(test.settings().workbenchPreferences).toEqual(settings.workbenchPreferences);
    expect(test.settings().projectSettingsOverrides[projectA]).toMatchObject({
      defaultAutoPull: true,
      workbenchPreferences: { models: { challenge: claude, explore: claude } },
    });
    expect(test.settings().projectSettingsOverrides[projectB]).toEqual(
      settings.projectSettingsOverrides[projectB],
    );
    expect(writes).toHaveBeenCalledOnce();
  });

  it("disables settings writes when the session lacks permission", async () => {
    const test = fixture("read-only", { canWrite: false });
    await using screen = await render(test.ui);
    using writes = interceptWrites();
    await expect.element(screen.getByRole("combobox", { name: "Execute" })).toBeDisabled();
    await expect
      .element(screen.getByRole("combobox", { name: "Challenge and audit" }))
      .toBeDisabled();
    await expect.element(screen.getByRole("combobox", { name: "Explore" })).toBeDisabled();
    await expect
      .element(screen.getByRole("textbox", { name: "Working conventions" }))
      .toBeDisabled();
    expect(writes).not.toHaveBeenCalled();
  });
});
