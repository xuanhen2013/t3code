import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  ServerProvider,
  ThreadId,
  type ModelSelection,
  type Spec,
  type SpecBlock,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { clearProjectSettingsOverrides, resolveProjectSettings } from "./projectSettings.ts";
import { applyServerSettingsPatch } from "./serverSettings.ts";
import {
  applySpecPatch,
  modelIdentity,
  selectChallenge,
  specExcerpt,
  summarizeSpec,
  workbenchModelPool,
} from "./workbench.ts";

const projectId = ProjectId.make("project-a");
const at = "2026-11-01T00:00:00.000Z";
const later = "2026-11-01T01:00:00.000Z";
const goal: SpecBlock = {
  blockId: "goal",
  kind: "goal",
  content: "Original goal",
  blockVersion: 1,
  lockedByHuman: false,
  order: 0,
  createdAt: at,
  updatedAt: at,
};
const initial: Spec = {
  id: "spec-a",
  projectId,
  ownerThreadId: ThreadId.make("thread-a"),
  title: "Feature",
  specRevision: 1,
  blocks: [goal],
};

const selection = (instanceId: string, model: string): ModelSelection => ({
  instanceId: ProviderInstanceId.make(instanceId),
  model,
});

describe("spec edits", () => {
  it("only advances semantic revision when a slice's intent changes", () => {
    const slice: SpecBlock = {
      blockId: "slice-a",
      kind: "slice",
      blockVersion: 1,
      lockedByHuman: false,
      order: 1,
      createdAt: at,
      updatedAt: at,
      content: { title: "Build", task: "Implement", dependsOn: [], statusRef: "queued" },
    };
    const spec = { ...initial, specRevision: 2, blocks: [goal, slice] };
    const status = applySpecPatch(
      spec,
      {
        blockId: slice.blockId,
        expectedBlockVersion: 1,
        value: { kind: "slice", content: { ...slice.content, statusRef: "running" } },
      },
      "human",
      later,
      "unused",
    );
    expect(status.spec.specRevision).toBe(2);
    expect(status.block).toMatchObject({ blockVersion: 2, content: { statusRef: "running" } });
    const intent = applySpecPatch(
      status.spec,
      {
        blockId: slice.blockId,
        expectedBlockVersion: 2,
        value: {
          kind: "slice",
          content: { ...slice.content, task: "Implement safely", statusRef: "running" },
        },
      },
      "human",
      later,
      "unused",
    );
    expect(intent.spec.specRevision).toBe(3);
    const unchanged = applySpecPatch(
      intent.spec,
      {
        blockId: slice.blockId,
        expectedBlockVersion: 3,
        value: {
          kind: "slice",
          content: {
            statusRef: "running",
            dependsOn: [],
            task: "Implement safely",
            title: "Build",
          },
        },
      },
      "human",
      later,
      "unused",
    );
    expect(unchanged.spec).toBe(intent.spec);
  });

  it("records only blocks actually included in the bounded worker excerpt", () => {
    const large: SpecBlock = { ...goal, blockId: "large", order: 1, content: "中".repeat(2000) };
    const excluded: SpecBlock = { ...goal, blockId: "excluded", order: 2, content: "Hidden" };
    const excerpt = specExcerpt({ ...initial, blocks: [goal, large, excluded] });
    expect(new TextEncoder().encode(excerpt.text).length).toBeLessThanOrEqual(3072);
    expect(excerpt.text).not.toContain("\uFFFD");
    expect(excerpt.blocks.map(({ blockId }) => blockId)).toEqual(["goal", "large"]);
    expect(excerpt.text).not.toContain("Hidden");
    expect(summarizeSpec({ ...initial, blocks: [goal, large, excluded] })).toBe(excerpt.text);

    const longTitle = { ...initial, title: "a".repeat(3068) + "🙂", blocks: [goal] };
    const summary = summarizeSpec(longTitle);
    expect(new TextEncoder().encode(summary).length).toBe(3070);
    expect(summary).toBe("# " + "a".repeat(3068));
    expect(summary).not.toContain("\uFFFD");
  });
  it("locks human edits, rejects stale same-block writes with a three-way conflict, and proposes agent edits", () => {
    const human = applySpecPatch(
      initial,
      { blockId: "goal", expectedBlockVersion: 1, value: { kind: "goal", content: "Human edit" } },
      "human",
      later,
      "unused",
    );
    expect(human.spec.specRevision).toBe(2);
    expect(human.block).toMatchObject({
      content: "Human edit",
      blockVersion: 2,
      lockedByHuman: true,
    });

    const stale = {
      blockId: "goal",
      expectedBlockVersion: 1,
      value: { kind: "goal" as const, content: "Agent edit" },
    };
    expect(() => applySpecPatch(human.spec, stale, "agent", later, "proposal-a", goal)).toThrow(
      expect.objectContaining({
        code: "revision_conflict",
        currentRevision: 2,
        conflict: { base: goal, current: human.block, proposed: stale },
      }),
    );
    const proposal = applySpecPatch(
      human.spec,
      { ...stale, expectedBlockVersion: 2, rationale: "Clarify the goal" },
      "agent",
      later,
      "proposal-a",
    );
    expect(proposal.spec).toBe(human.spec);
    expect(proposal.proposal).toMatchObject({
      blockId: "goal",
      expectedBlockVersion: 2,
      proposedContent: stale.value,
      status: "pending",
    });
    expect(() =>
      applySpecPatch(
        human.spec,
        { blockId: "goal", expectedBlockVersion: 2, lockedByHuman: false },
        "agent",
        later,
        "proposal-b",
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_request" }));
  });

  it("keeps evidence append-only and does not advance semantic revision for evidence or locks", () => {
    const evidence = applySpecPatch(
      initial,
      {
        blockId: "pin",
        expectedBlockVersion: 0,
        value: {
          kind: "evidence",
          content: {
            claim: "Observed",
            source: { kind: "artifact", artifactId: "artifact-a" },
            attemptId: "attempt-a",
            observedAt: at,
          },
        },
      },
      "probe",
      at,
      "unused",
    );
    expect(evidence.spec.specRevision).toBe(1);
    expect(evidence.change).toMatchObject({ fromRevision: 1, toRevision: 1 });
    const lock = applySpecPatch(
      evidence.spec,
      { blockId: "goal", expectedBlockVersion: 1, lockedByHuman: true },
      "human",
      later,
      "unused",
    );
    expect(lock.spec.specRevision).toBe(1);
    expect(lock.block).toMatchObject({ blockVersion: 2, lockedByHuman: true });
    expect(() =>
      applySpecPatch(
        lock.spec,
        {
          blockId: "pin",
          expectedBlockVersion: 1,
          value: {
            kind: "evidence",
            content: {
              claim: "Rewritten",
              source: { kind: "artifact", artifactId: "artifact-a" },
              attemptId: "attempt-a",
              observedAt: at,
            },
          },
        },
        "human",
        later,
        "unused",
      ),
    ).toThrow(expect.objectContaining({ code: "invalid_request" }));
  });
});

describe("workbench model settings", () => {
  it("inherits project model slots independently and restores the environment settings on reset", () => {
    const execute = selection("codex", "gpt-6");
    const challenge = selection("claude", "claude-sonnet");
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      workbenchPreferences: {
        models: { execute, challenge: null, explore: null },
        habits: "Keep changes small",
        diversity: "prefer",
      },
      projectSettingsOverrides: {
        [projectId]: { workbenchPreferences: { models: { challenge }, diversity: "require" } },
      },
    });
    const effective = resolveProjectSettings(settings, projectId);
    expect(effective.settings.workbenchPreferences).toEqual({
      models: { execute, challenge, explore: null },
      habits: "Keep changes small",
      diversity: "require",
    });
    expect(effective.sources.workbenchPreferences).toBe("project");
    const updated = applyServerSettingsPatch(settings, {
      projectSettingsOverrides: { [projectId]: { defaultAutoPull: true } },
    });
    expect(resolveProjectSettings(updated, projectId).settings.workbenchPreferences).toEqual(
      effective.settings.workbenchPreferences,
    );
    const cleared = applyServerSettingsPatch(updated, {
      projectSettingsOverrides: {
        [projectId]: clearProjectSettingsOverrides(updated, projectId, ["workbenchPreferences"]),
      },
    });
    expect(resolveProjectSettings(cleared, projectId).settings.workbenchPreferences).toEqual(
      settings.workbenchPreferences,
    );
  });

  it("prefers another publisher, then another family, and refuses unknown diversity when required", () => {
    const execute = modelIdentity(selection("codex", "gpt-6"), "codex");
    const sameFamily = { identity: modelIdentity(selection("other", "gpt-5"), "proxy") };
    const family = { identity: modelIdentity(selection("codex", "o3"), "codex") };
    const publisher = { identity: modelIdentity(selection("claude", "claude-sonnet"), "claude") };
    expect(selectChallenge(execute, [sameFamily, family, publisher], true)).toEqual(publisher);
    expect(selectChallenge(execute, [sameFamily, family], true)).toEqual(family);
    expect(selectChallenge(execute, [sameFamily], true)).toBeNull();
    expect(selectChallenge(execute, [sameFamily], false)?.identity.confidence).toBe("unknown");
  });

  it("excludes providers disabled for a project from the automatic pool", () => {
    const decode = Schema.decodeUnknownSync(ServerProvider);
    const provider = (instanceId: string, driver: string, model: string) =>
      decode({
        instanceId,
        driver,
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: at,
        models: [{ slug: model, name: model, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      });
    const settings = applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
      projectSettingsOverrides: {
        [projectId]: {
          providerInstances: { [ProviderInstanceId.make("codex")]: { enabled: false } },
        },
      },
    });
    const pool = workbenchModelPool(settings, projectId, [
      provider("codex", "codex", "gpt-6"),
      provider("claudeAgent", "claudeAgent", "claude-sonnet"),
    ]);
    expect(pool.map(({ selection: model }) => model.instanceId)).toEqual(["claudeAgent"]);
  });
});
