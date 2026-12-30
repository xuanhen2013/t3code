import { describe, expect, expectTypeOf, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { DEFAULT_READ_ALOUD_SETTINGS } from "./readAloud.ts";
import { type CommandId, ProjectId } from "./baseSchemas.ts";
import {
  ProviderDriverKind,
  ProviderInstanceEnvironment,
  ProviderInstanceId,
} from "./providerInstance.ts";
import {
  ClientSettingsSchema,
  ClaudeSettings,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForProjectMutation,
  resolveIdleCompaction,
  resolveProjectProviderInstanceEnabled,
  resolveProviderInstanceEnabled,
  resolveReportedProviderEnabled,
  ServerSettings,
  ServerSettingsPatch,
  withIdleCompaction,
} from "./settings.ts";
import {
  reviewerPresets,
  TaskLoopLaunchInput,
  TaskLoopRun as TaskLoopRunSchema,
  TaskLoopSubtasks,
} from "./taskLoop.ts";
import type {
  TaskCardPatch,
  TaskLoopConfigPatch,
  TaskLoopDeliveryTarget,
  TaskLoopReviewMode,
  TaskLoopRun,
} from "@t3tools/contracts/taskLoop";

const decodeClientSettings = Schema.decodeUnknownSync(ClientSettingsSchema);
const encodeClientSettings = Schema.encodeSync(ClientSettingsSchema);
const decodeServerSettings = Schema.decodeUnknownSync(ServerSettings);
const encodeProviderInstanceEnvironment = Schema.encodeSync(ProviderInstanceEnvironment);
const decodeProviderInstanceEnvironment = Schema.decodeSync(ProviderInstanceEnvironment);
// The environment variable shape builds released before secret references decode.
const decodeStringOnlyEnvironment = Schema.decodeUnknownSync(
  Schema.Array(
    Schema.Struct({ name: Schema.String, value: Schema.String, sensitive: Schema.Boolean }),
  ),
);
const decodeServerSettingsPatch = Schema.decodeUnknownSync(ServerSettingsPatch);
const encodeServerSettings = Schema.encodeSync(ServerSettings);
const encodeServerSettingsPatch = Schema.encodeSync(ServerSettingsPatch);
const decodeClaudeSettings = Schema.decodeUnknownSync(ClaudeSettings);

it("defaults telemetry off while decoding older saved tiers", () => {
  for (const decode of [decodeClientSettings, decodeServerSettings]) {
    expect(decode({}).telemetryTier).toBe("off");
    expect(decode({ telemetryTier: "minimal" }).telemetryTier).toBe("minimal");
    expect(decode({ telemetryTier: "full" }).telemetryTier).toBe("full");
    expect(decode({ telemetryTier: "unrecognized" }).telemetryTier).toBe("off");
  }
});

const acceptsSplit = Schema.is(TaskLoopSubtasks);
it("round-trips direct review requests and their origin while accepting older runs", () => {
  const decodeLaunch = Schema.decodeUnknownSync(TaskLoopLaunchInput);
  const request = {
    mode: "review_changes",
    requestId: "review-request",
    sourceThreadId: "source-thread",
    config: { reviewMode: "manual", reviewerPresetId: "reviewer" },
    note: "Review the current work",
    title: "Review changes",
  };
  expect(decodeLaunch(request)).toEqual(request);
  expect(
    decodeLaunch({ mode: "review_changes", requestId: "minimal", sourceThreadId: "source" }),
  ).toEqual({ mode: "review_changes", requestId: "minimal", sourceThreadId: "source" });
  expect(
    decodeLaunch({ requestId: "legacy", sourceThreadId: "source", requirement: "Implement it" }),
  ).toEqual({ requestId: "legacy", sourceThreadId: "source", requirement: "Implement it" });
  expect(decodeLaunch({ runId: "run", expectedRevision: 1 })).toEqual({
    runId: "run",
    expectedRevision: 1,
  });

  const run = {
    id: "run",
    revision: 1,
    projectId: "project",
    sourceThreadId: "source",
    throughMessageId: null,
    executionThreadId: null,
    commandId: null,
    messageId: null,
    phase: "completed",
    statusReason: { code: "development_completed" },
    badge: { color: "green", needsAttention: false, round: 1, maxRounds: 2 },
    config: {
      developerPresetId: null,
      reviewerPresetId: null,
      reviewMode: "auto",
      deliveryTarget: "local_commit",
      useWorktree: false,
    },
    developerSelection: null,
    reviewerSelection: null,
    runtimeMode: "full-access",
    card: null,
    questions: [],
    createdAt: "2026-11-01T00:00:00.000Z",
    updatedAt: "2026-11-01T00:00:00.000Z",
  };
  const decodeRun = Schema.decodeUnknownSync(TaskLoopRunSchema);
  const encodeRun = Schema.encodeSync(TaskLoopRunSchema);
  for (const reviewOrigin of ["working_tree", "branch"]) {
    const decoded = decodeRun({ ...run, reviewOrigin });
    expect(decodeRun(encodeRun(decoded))).toMatchObject({ reviewOrigin });
  }
  expect(decodeRun(run)).not.toHaveProperty("reviewOrigin");
  expect(() => decodeRun({ ...run, reviewOrigin: "other" })).toThrow();

  const selection = { instanceId: "reviewer", model: "review-model" };
  const panel = [
    ...(["challenge", "review"] as const).flatMap((stage) =>
      (["succeeded", "failed", "timed_out"] as const).map((status) => ({
        stage,
        selection,
        status,
      })),
    ),
    { stage: "review", selection, status: "running", threadId: "review-thread" },
    { stage: "review", selection, status: "running" },
    { stage: "review", selection, status: "succeeded", threadId: "finished-review-thread" },
    { stage: "review", selection, status: "skipped", skipReason: "same_as_developer" },
    { stage: "review", selection, status: "skipped" },
  ];
  const withPanel = decodeRun({ ...run, reviewPanel: panel });
  expect(withPanel.reviewPanel).toEqual(panel);
  expect(decodeRun(encodeRun(withPanel)).reviewPanel).toEqual(panel);
  expect(() =>
    decodeRun({ ...run, reviewPanel: [{ stage: "review", selection, status: "unknown" }] }),
  ).toThrow();
  expect(() =>
    decodeRun({
      ...run,
      reviewPanel: [{ stage: "review", selection, status: "skipped", skipReason: "unknown" }],
    }),
  ).toThrow();
});

it("limits approved splits to disjoint, literal repository paths", () => {
  const task = (id: string, ...fileScopes: string[]) => ({ id, title: id, goal: id, fileScopes });
  const a = task("a", "src/api", "docs/a.md");
  expect(acceptsSplit([a, task("b", "src/api-client", "docs/b.md")])).toBe(true);
  for (const path of [
    "",
    ".",
    "..",
    "../lib",
    "/absolute",
    "a//b",
    "src/./lib",
    "a/../b",
    ".git/config",
    "a/.GIT/refs",
    "C:/code",
    "a\\b",
    "src/**",
    "src/[ab]",
    "a/",
    "src",
    "src/api",
    "SRC/API/v1",
    "docs/a.md",
    "api\0secret",
  ]) {
    expect(acceptsSplit([a, task("b", path)]), path).toBe(false);
  }
  expect(acceptsSplit([a, task("b")])).toBe(false);
  expect(acceptsSplit([a, task("a", "distinct")])).toBe(false);
  expect(acceptsSplit([a, task("b", ...Array.from({ length: 9 }, (_, i) => String(i)))])).toBe(
    false,
  );
  expect(acceptsSplit([a, task("b", "b"), task("c", "c"), task("d", "d")])).toBe(false);
});

describe("model preset settings", () => {
  const preset = {
    id: "preset-astra",
    alias: "Astra",
    providerInstanceId: "disconnected-provider",
    model: "retired-model",
    options: [{ id: "reasoningEffort", value: "max" }],
  };

  it("defaults to no presets and round-trips a preset whose provider or model is unavailable", () => {
    expect(decodeServerSettings({}).modelPresets).toEqual([]);
    const settings = decodeServerSettings({ modelPresets: [preset] });
    expect(settings.modelPresets).toEqual([preset]);
    expect(decodeServerSettings(encodeServerSettings(settings)).modelPresets).toEqual([preset]);
    expect(
      decodeServerSettings({ modelPresets: [{ ...preset, note: "Legacy note" }] }).modelPresets,
    ).toEqual([preset]);
    expect(decodeServerSettingsPatch({ modelPresets: [] }).modelPresets).toEqual([]);
  });

  it("defaults missing partners on older settings and preserves explicit choices", () => {
    expect(decodeServerSettings({ modelPresets: [preset] }).taskLoopDefaults).toEqual({
      developerPresetId: null,
      reviewerPresetId: null,
      reviewMode: "auto",
    });
    const taskLoopDefaults = {
      developerPresetId: preset.id,
      reviewerPresetId: null,
      reviewMode: "manual",
    };
    const saved = decodeServerSettings({ modelPresets: [preset], taskLoopDefaults });
    expect(decodeServerSettings(encodeServerSettings(saved)).taskLoopDefaults).toEqual(
      taskLoopDefaults,
    );
    expect(() =>
      decodeServerSettingsPatch({ taskLoopDefaults: { reviewMode: "unlimited" } }),
    ).toThrow();

    expect(reviewerPresets({ reviewerPresetIds: [], reviewerPresetId: "old" })).toEqual({
      reviewerPresetIds: [],
      reviewerPresetId: null,
    });
    for (const reviewerPresetIds of [["x", "x"], ["a", "b", "c", "d"], [""], ["x".repeat(129)]]) {
      expect(() =>
        decodeServerSettingsPatch({ taskLoopDefaults: { reviewerPresetIds } }),
      ).toThrow();
      expect(() => decodeServerSettings({ taskLoopDefaults: { reviewerPresetIds } })).toThrow();
    }

    expectTypeOf<TaskLoopReviewMode>().toEqualTypeOf<TaskLoopRun["config"]["reviewMode"]>();
    expectTypeOf<TaskLoopDeliveryTarget>().toEqualTypeOf<TaskLoopRun["config"]["deliveryTarget"]>();
    expectTypeOf<TaskLoopConfigPatch>().toMatchTypeOf<Partial<TaskLoopRun["config"]>>();
    expectTypeOf<TaskCardPatch>().toMatchTypeOf<Partial<NonNullable<TaskLoopRun["card"]>>>();
  });

  it("rejects duplicate identities or Unicode-normalized aliases and invalid preset fields", () => {
    const duplicateAlias = { ...preset, id: "another", alias: "ＡＳＴＲＡ" };
    const duplicateId = { ...preset, alias: "Other" };
    for (const modelPresets of [
      [preset, duplicateAlias],
      [preset, duplicateId],
      [{ ...preset, alias: "@Astra" }],
      [{ ...preset, alias: "x".repeat(25) }],
    ]) {
      expect(() => decodeServerSettings({ modelPresets })).toThrow();
      expect(() => decodeServerSettingsPatch({ modelPresets })).toThrow();
    }
  });

  it("accepts only NFKC letter, mark, number, underscore and hyphen aliases of at most 24 characters", () => {
    for (const alias of [
      "Astra",
      "Café",
      "Cafe\u0301",
      "x\u0308yz",
      "安全审查",
      "coder_2",
      "gpt-fast",
      "Ａｓｔｒａ",
      "𐐀".repeat(24),
      "㍻".repeat(12),
    ]) {
      const input = { modelPresets: [{ ...preset, alias }] };
      expect(() => decodeServerSettings(input), alias).not.toThrow();
      expect(() => decodeServerSettingsPatch(input), alias).not.toThrow();
    }
    for (const alias of [
      "",
      " ",
      " Astra",
      "Astra ",
      "Astra\u00a0",
      "two words",
      "two\twords",
      "@Astra",
      "＠Astra",
      "Astra.name",
      "Astra/path",
      "Astra／path",
      "Astra\\path",
      'Astra"name',
      "Astra'name",
      "Astra:name",
      "*Astra*",
      "[Astra]",
      "`Astra`",
      "#Astra",
      "Astra🔥",
      "Astra\u200dName",
      "x".repeat(25),
      "𐐀".repeat(25),
      "㍻".repeat(13),
    ]) {
      const input = { modelPresets: [{ ...preset, alias }] };
      expect(() => decodeServerSettings(input), JSON.stringify(alias)).toThrow();
      expect(() => decodeServerSettingsPatch(input), JSON.stringify(alias)).toThrow();
    }
  });
});

describe("storage cleanup settings", () => {
  it("keeps cleanup disabled for existing installations", () => {
    expect(decodeServerSettings({}).worktreeCleanup).toBeNull();
    expect(decodeServerSettings({}).storageCleanup).toEqual({
      worktreeAfterDays: null,
      worktreeSettledAfterDays: null,
      worktreeOnMerge: false,
      worktreeOnDelete: false,
      worktreeUnchanged: false,
      worktreeKeepWhen: "uncommitted-changes",
      browserArtifactsAfterDays: null,
      logsAfterDays: null,
    });
  });

  it("decodes older custom rules with the default local-file policy", () => {
    const settings = decodeServerSettings({
      worktreeCleanup: {
        mode: "custom",
        rules: {
          worktreeAfterDays: 8,
          worktreeOnMerge: false,
          worktreeOnDelete: false,
          worktreeUnchanged: false,
        },
      },
    });
    expect(settings.worktreeCleanup).toMatchObject({
      rules: { worktreeKeepWhen: "uncommitted-changes" },
    });
    expect(
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } }),
    ).toEqual({ storageCleanup: { worktreeKeepWhen: "tracked-changes" } });
    expect(() =>
      decodeServerSettingsPatch({ storageCleanup: { worktreeKeepWhen: "unknown" } }),
    ).toThrow();
  });
});

describe("ServerSettings secret providers", () => {
  it("stores a provider environment secret reference in a layout older builds still decode", () => {
    const providerInstances = (secret: unknown) => ({
      codex: {
        driver: "codex",
        environment: [
          { name: "OPENAI_API_KEY", sensitive: true, value: "", secret },
          { name: "BASE_URL", value: "https://example.test" },
        ],
      },
    });
    const secret = { provider: "personal", reference: "op://Private/OpenAI/credential" };
    const environment = decodeServerSettings({ providerInstances: providerInstances(secret) })
      .providerInstances[ProviderInstanceId.make("codex")]?.environment;
    expect(environment).toEqual([
      { name: "OPENAI_API_KEY", value: secret, sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    const encoded = encodeProviderInstanceEnvironment(environment ?? []);
    expect(encoded).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true, secret },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);
    expect(decodeProviderInstanceEnvironment(encoded)).toEqual(environment);
    expect(decodeStringOnlyEnvironment(encoded)).toEqual([
      { name: "OPENAI_API_KEY", value: "", sensitive: true },
      { name: "BASE_URL", value: "https://example.test", sensitive: false },
    ]);

    for (const invalid of [
      { provider: "My Vault", reference: "op://a/b/c" },
      { provider: "personal", reference: " " },
      { provider: "personal", reference: "op://Private/OpenAI\n/credential" },
      { provider: "personal", reference: "x".repeat(1025) },
    ]) {
      expect(() =>
        decodeServerSettings({ providerInstances: providerInstances(invalid) }),
      ).toThrow();
    }
  });
});

describe("custom model settings", () => {
  const capabilities = {
    optionDescriptors: [
      {
        id: "effort",
        label: "Reasoning",
        type: "select",
        options: [{ id: "high", label: "High", isDefault: true }],
      },
    ],
  };

  it("accepts legacy bare slugs alongside full entries", () => {
    const decoded = decodeClaudeSettings({
      customModels: ["bare-slug", { slug: "named", name: "Named", capabilities }],
    });
    expect(decoded.customModels).toEqual([
      "bare-slug",
      { slug: "named", name: "Named", capabilities },
    ]);
  });
});

describe("resolveIdleCompaction", () => {
  it("lets a Claude instance override the global default", () => {
    const settings = decodeServerSettings({
      idleCompaction: "off",
      providerInstances: {
        claude_work: { driver: "claudeAgent", config: { idleCompaction: "onReturn" } },
        claude_personal: { driver: "claudeAgent" },
      },
    });
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_work"))).toBe(
      "onReturn",
    );
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claude_personal"))).toBe("off");
    expect(resolveIdleCompaction(settings, ProviderInstanceId.make("claudeAgent"))).toBe("off");
  });

  it("keeps the legacy switch a boolean, as shipped clients decode it", () => {
    const encode = Schema.encodeSync(Schema.toCodecJson(ServerSettings));
    for (const mode of ["onReturn", "beforeCacheExpires", "off"] as const) {
      const encoded = encode(withIdleCompaction(DEFAULT_SERVER_SETTINGS, mode)) as {
        readonly compactIdleThreads: unknown;
        readonly idleCompaction: unknown;
      };
      expect(encoded.compactIdleThreads).toBe(mode === "beforeCacheExpires");
      expect(encoded.idleCompaction).toBe(mode);
    }
  });
});

describe("ClientSettings quit confirmation", () => {
  it.each([
    [true, "hold"],
    [false, "direct"],
  ] as const)("migrates the legacy %s value to %s", (legacyValue, mode) => {
    const settings = decodeClientSettings({ confirmQuit: legacyValue });

    expect(settings.confirmQuit).toBe(mode);
    expect(encodeClientSettings(settings).confirmQuit).toBe(mode);
  });
});

describe("provider enabled defaults", () => {
  it("resolves instance enabled state with explicit false winning", () => {
    const cursor = ProviderDriverKind.make("cursor");
    const codex = ProviderDriverKind.make("codex");
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: {} })).toBe(false);
    expect(resolveProviderInstanceEnabled({ driver: codex, config: {} })).toBe(true);
    expect(
      resolveProviderInstanceEnabled({ driver: ProviderDriverKind.make("ollama"), config: {} }),
    ).toBe(true);
    expect(resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: {} })).toBe(
      true,
    );
    expect(resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: {} })).toBe(
      false,
    );
    expect(resolveProviderInstanceEnabled({ driver: cursor, config: { enabled: true } })).toBe(
      true,
    );
    expect(
      resolveProviderInstanceEnabled({ driver: cursor, enabled: true, config: { enabled: false } }),
    ).toBe(false);
    expect(
      resolveProviderInstanceEnabled({ driver: codex, enabled: false, config: { enabled: true } }),
    ).toBe(false);
  });
});

describe("ServerSettings.sourceControlWritingStyle", () => {
  it.each([
    { legacy: "", mode: "repo_conventions", customInstructions: "" },
    {
      legacy: "  Prefer concise wording.\nKeep issue references.  ",
      mode: "custom",
      customInstructions: "Prefer concise wording.\nKeep issue references.",
    },
  ])("normalizes legacy writing style $legacy in snapshots only", ({ legacy, ...expected }) => {
    const style = { ...expected, followChangeRequestTemplates: true };
    for (const [input, normalized] of [
      [{ sourceControlWritingStyle: legacy }, { sourceControlWritingStyle: style }],
      [
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: legacy } } },
        { projectSettingsOverrides: { project: { sourceControlWritingStyle: style } } },
      ],
    ] as const) {
      const settings = decodeServerSettings(input);
      expect(settings).toMatchObject(normalized);
      expect(encodeServerSettings(settings)).toMatchObject(normalized);
      expect(() => decodeServerSettingsPatch(input)).toThrow();
    }
  });
});

const decodeDeviceHostSettings = Schema.decodeSync(ServerSettings);

it("validates remote device hosts and rejects ambiguous host ids", () => {
  const host = { id: "mini", label: "Mac mini", target: "user@mini", port: 2222 };
  // Hosts saved before Expo hosts existed have no `kind`; they are SSH hosts.
  expect(decodeDeviceHostSettings({ deviceHosts: [host] }).deviceHosts).toEqual([
    { kind: "ssh", ...host },
  ]);
  expect(() => decodeDeviceHostSettings({ deviceHosts: [host, host] })).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, id: "local" }] })).toThrow();
  expect(() =>
    decodeDeviceHostSettings({ deviceHosts: [{ ...host, target: "-oProxyCommand=bad" }] }),
  ).toThrow();
  expect(() => decodeDeviceHostSettings({ deviceHosts: [{ ...host, port: 0 }] })).toThrow();
});

describe("ServerSettings project overrides across versions", () => {
  it("sends back an override key from a newer server when an older client edits the entry", () => {
    const projectId = ProjectId.make("project-a");
    // As an older client reads a newer server's settings, with one key it does not know.
    const entry = decodeServerSettings({
      projectSettingsOverrides: {
        [projectId]: { defaultAutoPull: true, addedByNewerServer: { mode: "kept" } },
      },
    }).projectSettingsOverrides[projectId];

    const sent = encodeServerSettingsPatch({
      projectSettingsOverrides: { [projectId]: { ...entry, defaultAutoPull: false } },
    });

    expect(decodeServerSettingsPatch(sent).projectSettingsOverrides?.[projectId]).toEqual({
      defaultAutoPull: false,
      addedByNewerServer: { mode: "kept" },
    });
  });
});

describe("resolveReportedProviderEnabled", () => {
  const instanceId = ProviderInstanceId.make("grok");
  const projectId = ProjectId.make("project-a");
  const grok = { driver: ProviderDriverKind.make("grok"), enabled: true };
  const settings: ServerSettings = {
    ...DEFAULT_SERVER_SETTINGS,
    providerInstances: { [instanceId]: grok },
  };
  // Older servers omit `availability`.
  const live = {
    instanceId,
    driver: "grok",
    enabled: true,
    installed: true,
    auth: { status: "authenticated" },
  };

  it("keeps a legacy Grok an older server still runs selectable", () => {
    expect(resolveReportedProviderEnabled(settings, null, live)).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, { ...live, auth: { status: "unknown" } }),
    ).toBe(true);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        auth: { status: "unauthenticated" },
      }),
    ).toBe(false);
    expect(
      resolveReportedProviderEnabled(settings, null, {
        ...live,
        installed: false,
        availability: "unavailable",
      }),
    ).toBe(false);
  });

  it("still honors every off switch for a live legacy Grok", () => {
    const off = (instance: ServerSettings["providerInstances"][ProviderInstanceId]) =>
      resolveReportedProviderEnabled(
        { ...settings, providerInstances: { [instanceId]: instance } },
        null,
        live,
      );
    expect(off({ ...grok, enabled: false })).toBe(false);
    expect(off({ driver: grok.driver, config: { enabled: false } })).toBe(false);
    expect(
      resolveReportedProviderEnabled(
        {
          ...settings,
          projectSettingsOverrides: {
            [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
          },
        },
        projectId,
        live,
      ),
    ).toBe(false);
  });
});

describe("resolveProjectProviderInstanceEnabled", () => {
  const projectId = "project-a" as ProjectId;
  const instanceId = ProviderInstanceId.make("codex_work");

  it("lets a project disable an instance the machine enabled", () => {
    const settings: ServerSettings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: {
        [instanceId]: { driver: ProviderDriverKind.make("codex"), enabled: true },
      },
      projectSettingsOverrides: {
        [projectId]: { providerInstances: { [instanceId]: { enabled: false } } },
      },
    };
    expect(resolveProjectProviderInstanceEnabled(settings, projectId, instanceId)).toBe(false);
  });
});

describe("requiredScopesForProjectMutation", () => {
  it("adds the settings scope only when a mutation carries scripts", () => {
    const projectId = "project-1" as ProjectId;
    const commandId = "command-1" as CommandId;
    expect(
      requiredScopesForProjectMutation({ type: "project.update", commandId, projectId }),
    ).toEqual(["orchestration:operate"]);
    expect(
      requiredScopesForProjectMutation({
        type: "project.update",
        commandId,
        projectId,
        scripts: [],
      }),
    ).toEqual(["orchestration:operate", "settings:write"]);
  });
});

describe("server model preferences", () => {
  it("distinguishes unmigrated lists from deliberately cleared lists", () => {
    expect(decodeServerSettings({})).toMatchObject({
      favorites: null,
      providerModelPreferences: null,
    });
    const input = { favorites: [], providerModelPreferences: {} };
    expect(encodeServerSettings(decodeServerSettings(input))).toMatchObject(input);
    expect(decodeServerSettingsPatch(input)).toEqual(input);
  });
});

it.each(["chatgpt", "openai"])(
  "disables retired %s read aloud without resetting other preferences",
  (provider) => {
    const settings = decodeClientSettings({
      speechCorrectionWord: "correct",
      readAloud: {
        ...DEFAULT_READ_ALOUD_SETTINGS,
        provider,
        speed: 1.25,
        backgroundPlayback: false,
      },
    });
    expect(settings.readAloud).toEqual({
      ...DEFAULT_READ_ALOUD_SETTINGS,
      provider: "off",
      speed: 1.25,
      backgroundPlayback: false,
    });
    expect(settings.speechCorrectionWord).toBe("correct");
  },
);
