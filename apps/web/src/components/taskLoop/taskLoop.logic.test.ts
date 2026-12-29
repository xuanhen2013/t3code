import { describe, expect, it } from "vite-plus/test";
import { MessageId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import type {
  ChallengeQuestion,
  TaskCardContent,
  TaskLoopConfig,
  TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import {
  answerTaskQuestion,
  editTaskCard,
  taskCardSubmission,
  taskLoopColor,
  taskLoopHistoryCutoff,
  taskLoopPriority,
  taskLoopRecipe,
  taskLoopTargets,
  taskPlanMarkdown,
  taskPlanQuote,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";

import type { TimelineEntry } from "../../session-logic";
import { isChallengeShortcut, taskLoopHistory, taskLoopStartAction } from "./taskLoop.logic";

const timestamp = "2026-11-01T00:00:00.000Z";
const through = MessageId.make("through");
const executionThread = ThreadId.make("execution");
const config: TaskLoopConfig = {
  developerPresetId: null,
  reviewerPresetId: null,
  reviewMode: "auto",
  useWorktree: true,
  deliveryTarget: "local_commit",
};

function run(overrides: Partial<TaskLoopRun> = {}): TaskLoopRun {
  return {
    id: "loop",
    revision: 1,
    projectId: ProjectId.make("project"),
    sourceThreadId: ThreadId.make("source"),
    throughMessageId: through,
    executionThreadId: executionThread,
    commandId: null,
    messageId: null,
    phase: "developing",
    statusReason: { code: "running" },
    badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 3 },
    config,
    developerSelection: null,
    reviewerSelection: null,
    runtimeMode: "full-access",
    card: null,
    questions: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides,
  };
}

function keydown(overrides: Partial<KeyboardEvent> = {}): KeyboardEvent {
  return {
    key: "K",
    code: "KeyK",
    altKey: true,
    shiftKey: true,
    ctrlKey: false,
    metaKey: false,
    isComposing: false,
    repeat: false,
    defaultPrevented: false,
    ...overrides,
  } as KeyboardEvent;
}

function message(id: string): TimelineEntry {
  const messageId = MessageId.make(id);
  return {
    id: `entry-${id}`,
    kind: "message",
    createdAt: timestamp,
    message: {
      id: messageId,
      role: "user",
      text: id,
      runId: null,
      streaming: false,
      createdAt: timestamp,
      updatedAt: timestamp,
    },
  };
}

function sentMessage(id: string): TimelineEntry {
  return { id, kind: "sent-message", createdAt: timestamp, runId: null, text: id };
}

function repository(remoteUrl: string, provider?: string): RepositoryIdentity {
  return {
    canonicalKey: "example/repo",
    locator: { source: "git-remote", remoteName: "origin", remoteUrl },
    ...(provider ? { provider: SourceControlProviderKind.make(provider) } : {}),
  };
}

const settings: Pick<ServerSettings, "taskLoopDefaults" | "modelPresets"> = {
  taskLoopDefaults: {
    developerPresetId: "default-dev",
    reviewerPresetId: "default-review",
    reviewMode: "auto",
  },
  modelPresets: ["default-dev", "default-review", "remembered", "override"].map((id) => ({
    id,
    alias: id,
    providerInstanceId: ProviderInstanceId.make("provider"),
    model: "model",
    options: [],
  })),
};

const card: TaskCardContent = {
  title: "Original title",
  goal: "Original goal",
  scope: ["Original scope"],
  nonGoals: ["Original non-goal"],
  acceptance: ["Original acceptance"],
  codeAnchors: [{ path: "src/original.ts", note: "Original anchor" }],
  deliveryTarget: "local_commit",
};

const questions: ChallengeQuestion[] = [
  {
    id: "approach",
    question: "Which approach?",
    evidence: "Existing code",
    impact: "Changes scope",
    selectedOptionId: null,
    customNote: null,
    options: [
      {
        id: "large",
        label: "Large",
        cardPatch: {
          title: "Large title",
          scope: ["First scope", "Second scope"],
          codeAnchors: [{ path: "src/large.ts", note: "Large anchor" }],
          deliveryTarget: "pull_request",
        },
      },
      { id: "small", label: "Small", cardPatch: { scope: ["Small scope"] } },
    ],
  },
  {
    id: "title",
    question: "Which title?",
    evidence: "Context",
    impact: "Changes title",
    selectedOptionId: null,
    customNote: null,
    options: [{ id: "custom-title", label: "Custom title", cardPatch: { title: "Other title" } }],
  },
];

describe("task loop start", () => {
  it.each([
    ["", false, false, null],
    [" \n ", false, true, null],
    ["", true, false, null],
    ["  ", true, true, "challenge"],
    ["  requirement  ", false, false, "launch"],
    ["requirement", true, true, "challenge"],
    [`  ${"x".repeat(24_000)}  `, false, false, "launch"],
    ["x".repeat(24_000), true, true, "challenge"],
    ["x".repeat(24_001), true, true, "too-long"],
  ])("routes draft and history to the correct entry", (draft, hasHistory, challenge, expected) => {
    expect(taskLoopStartAction(draft, hasHistory, challenge)).toBe(expected);
  });

  it("only handles the challenge shortcut when no active binding claims it", () => {
    const composerBinding = compileResolvedKeybindingsConfig([
      { key: "alt+shift+k", command: "commandPalette.toggle", when: "composerFocus" },
    ]);
    const terminalBinding = compileResolvedKeybindingsConfig([
      { key: "alt+shift+k", command: "commandPalette.toggle", when: "terminalFocus" },
    ]);
    expect(isChallengeShortcut(keydown(), DEFAULT_RESOLVED_KEYBINDINGS)).toBe(true);
    expect(isChallengeShortcut(keydown(), composerBinding)).toBe(false);
    expect(isChallengeShortcut(keydown(), terminalBinding)).toBe(true);

    for (const overrides of [
      { code: "KeyJ" },
      { altKey: false },
      { shiftKey: false },
      { ctrlKey: true },
      { metaKey: true },
      { isComposing: true },
      { repeat: true },
      { defaultPrevented: true },
    ]) {
      expect(isChallengeShortcut(keydown(overrides), [])).toBe(false);
    }
  });
});

describe("task loop history", () => {
  it("collapses through the source message without losing later messages or other entries", () => {
    const entries = [
      message("first"),
      sentMessage("through"),
      message("through"),
      sentMessage("later-work"),
      message("later"),
    ];
    expect(taskLoopHistory(entries, through)).toEqual({ count: 2, remaining: entries.slice(3) });
    expect(taskLoopHistory(entries, null)).toBeNull();
    expect(taskLoopHistory(entries, MessageId.make("missing"))).toBeNull();
  });

  it("hides history only after execution has started, preserving failures and unstarted pauses", () => {
    for (const phase of ["challenging", "awaiting_card", "cancelled", "failed"] as const) {
      expect(taskLoopHistoryCutoff(run({ phase }))).toBeNull();
    }
    for (const phase of [
      "developing",
      "checking",
      "reviewing",
      "awaiting_decision",
      "delivering",
      "completed",
    ] as const) {
      expect(taskLoopHistoryCutoff(run({ phase }))).toBe(through);
    }
    expect(taskLoopHistoryCutoff(null)).toBeNull();
    expect(taskLoopHistoryCutoff(run({ phase: "paused", executionThreadId: null }))).toBeNull();
    expect(taskLoopHistoryCutoff(run({ phase: "paused" }))).toBe(through);
    expect(taskLoopHistoryCutoff(run({ throughMessageId: null }))).toBeNull();
  });
});

describe("task loop recipe", () => {
  it("detects supported delivery targets from providers and Git remote URLs", () => {
    expect(taskLoopTargets(null, true)).toEqual(["local_commit"]);
    expect(taskLoopTargets(repository("https://github.com/acme/app"), false)).toEqual([
      "local_commit",
    ]);
    for (const remote of ["git@gitee.com:acme/app.git", "https://gitee.com/acme/app"]) {
      expect(taskLoopTargets(repository(remote), true)).toEqual(["local_commit", "gitee_push"]);
    }
    for (const remote of [
      "git@github.com:acme/app.git",
      "https://github.com/acme/app",
      "ssh://git@gitlab.example.com/acme/app",
    ]) {
      expect(taskLoopTargets(repository(remote), true)).toEqual(["local_commit", "pull_request"]);
    }
    expect(taskLoopTargets(repository("https://example.test/repo", "gitee"), true)).toEqual([
      "local_commit",
      "gitee_push",
    ]);
    expect(taskLoopTargets(repository("https://example.test/repo", "github"), true)).toEqual([
      "local_commit",
      "pull_request",
    ]);
    expect(taskLoopTargets(repository("https://notgithub.com/acme/app"), true)).toEqual([
      "local_commit",
    ]);
  });

  it("combines defaults, remembered choices, explicit overrides, and locked fields", () => {
    const input = {
      settings,
      remembered: undefined,
      overrides: {},
      locked: new Set<keyof TaskLoopConfig>(),
      targets: ["local_commit", "pull_request"] as const,
      isGit: true,
      useWorktree: true,
    };
    expect(taskLoopRecipe(input)).toEqual({
      developerPresetId: "default-dev",
      reviewerPresetId: "default-review",
      reviewMode: "auto",
      useWorktree: true,
      deliveryTarget: "pull_request",
    });

    const remembered: TaskLoopConfig = {
      developerPresetId: "remembered",
      reviewerPresetId: "remembered",
      reviewMode: "manual",
      useWorktree: true,
      deliveryTarget: "local_commit",
    };
    expect(taskLoopRecipe({ ...input, remembered })).toEqual(remembered);
    expect(
      taskLoopRecipe({
        ...input,
        remembered,
        overrides: {
          developerPresetId: "override",
          reviewerPresetId: null,
          reviewMode: "auto",
          useWorktree: false,
          deliveryTarget: "pull_request",
        },
      }),
    ).toEqual({
      developerPresetId: "override",
      reviewerPresetId: null,
      reviewMode: "auto",
      useWorktree: false,
      deliveryTarget: "pull_request",
    });
    expect(
      taskLoopRecipe({
        ...input,
        remembered,
        overrides: { developerPresetId: "override", reviewerPresetId: null, reviewMode: "manual" },
        locked: new Set(["developerPresetId", "reviewerPresetId", "reviewMode"]),
      }),
    ).toMatchObject(settings.taskLoopDefaults);
  });

  it("falls back from stale presets and unavailable targets, and never enables a non-Git worktree", () => {
    const remembered: TaskLoopConfig = {
      ...config,
      developerPresetId: "removed",
      reviewerPresetId: "remembered",
      deliveryTarget: "pull_request",
    };
    expect(
      taskLoopRecipe({
        settings,
        remembered,
        overrides: { reviewerPresetId: "also-removed", deliveryTarget: "gitee_push" },
        locked: new Set(),
        targets: taskLoopTargets(null, false),
        isGit: false,
        useWorktree: true,
      }),
    ).toEqual({
      developerPresetId: "default-dev",
      reviewerPresetId: "default-review",
      reviewMode: "auto",
      useWorktree: false,
      deliveryTarget: "local_commit",
    });
    expect(
      taskLoopRecipe({
        settings,
        remembered,
        overrides: {},
        locked: new Set(),
        targets: taskLoopTargets(repository("git@gitee.com:acme/app.git"), true),
        isGit: true,
        useWorktree: false,
      }).deliveryTarget,
    ).toBe("gitee_push");
  });
});

describe("task card answers", () => {
  it("switches and clears option patches while preserving unrelated manual edits", () => {
    let state = editTaskCard(card, questions);
    state = { ...state, fields: { ...state.fields, goal: "My edited goal" } };
    state = answerTaskQuestion(state, "approach", { selectedOptionId: "large" });
    expect(state.fields).toMatchObject({
      title: "Large title",
      goal: "My edited goal",
      scope: ["First scope", "Second scope"],
      codeAnchors: [{ path: "src/large.ts", note: "Large anchor" }],
      deliveryTarget: "pull_request",
    });

    state = answerTaskQuestion(state, "title", { selectedOptionId: "custom-title" });
    expect(state.fields.title).toBe("Other title");
    state = answerTaskQuestion(state, "title", { selectedOptionId: null });
    expect(state.fields.title).toBe("Large title");
    state = answerTaskQuestion(state, "title", { selectedOptionId: "custom-title" });
    state = answerTaskQuestion(state, "approach", { selectedOptionId: "small" });
    expect(state.fields).toMatchObject({
      title: "Other title",
      goal: "My edited goal",
      scope: ["Small scope"],
      codeAnchors: card.codeAnchors,
      deliveryTarget: "local_commit",
    });
    state = answerTaskQuestion(state, "title", { selectedOptionId: null });
    state = answerTaskQuestion(state, "approach", { selectedOptionId: null });
    expect(state.fields).toEqual({
      ...editTaskCard(card, questions).fields,
      goal: "My edited goal",
    });
  });

  it("retains an edited patched field when only a note changes", () => {
    let state = answerTaskQuestion(editTaskCard(card, questions), "approach", {
      selectedOptionId: "large",
    });
    state = { ...state, fields: { ...state.fields, title: "My adjusted title" } };
    state = answerTaskQuestion(state, "approach", { customNote: "More detail" });
    expect(state.fields.title).toBe("My adjusted title");
    expect(state.questions[0]?.customNote).toBe("More detail");
  });

  it("restores the short card after switching away from a multi-section option", () => {
    const simple = { ...card, scope: [] };
    const detailed = {
      goal: Array.from({ length: 9 }, (_, i) => `## Contract ${i}\n  Keep v${i} compatible.`).join(
        "\n\n",
      ),
      nonGoals: ["Preserve old keys", "No storage changes"],
      acceptance: Array.from({ length: 16 }, (_, i) => `Client ${i} still connects`),
    };
    const state = editTaskCard(simple, [
      {
        ...questions[0]!,
        options: [
          { id: "detail", label: "Cover all clients", cardPatch: detailed },
          { id: "simple", label: "Fix only this client" },
        ],
      },
    ]);
    const patched = answerTaskQuestion(state, "approach", { selectedOptionId: "detail" });
    expect(taskCardSubmission(patched).card).toEqual({ ...simple, ...detailed });
    const restored = answerTaskQuestion(patched, "approach", { selectedOptionId: "simple" });
    expect(taskCardSubmission(restored).card).toEqual(simple);
  });

  it("trims edits and notes, preserves legacy scope entries and finds the first unanswered question", () => {
    const state = editTaskCard({ ...card, scope: ["one\n  detail", "two"] }, questions);
    const edited = {
      ...state,
      fields: {
        ...state.fields,
        title: " Title one \n Title two ",
        goal: " Goal one \n\n Goal two ",
        nonGoals: " omit \n ",
        acceptance: " pass one \n pass two ",
        codeAnchors: [
          { path: "src/a.ts", note: "A" },
          { path: "src/b.ts", note: "B" },
        ],
      },
      questions: [
        { ...questions[0]!, selectedOptionId: "small", customNote: "  clarify  " },
        { ...questions[1]!, selectedOptionId: null, customNote: "  note-only answer  " },
        { ...questions[1]!, id: "unanswered", selectedOptionId: null, customNote: "   " },
      ],
    };
    const submission = taskCardSubmission(edited);
    expect(submission.card).toEqual({
      title: "Title one \n Title two",
      goal: "Goal one \n\n Goal two",
      scope: ["one\n  detail", "two"],
      nonGoals: ["omit"],
      acceptance: ["pass one", "pass two"],
      codeAnchors: edited.fields.codeAnchors,
      deliveryTarget: "local_commit",
    });
    expect(submission.answers).toEqual([
      { id: "approach", selectedOptionId: "small", customNote: "clarify" },
      { id: "title", selectedOptionId: null, customNote: "note-only answer" },
      { id: "unanswered", selectedOptionId: null, customNote: null },
    ]);
    expect(submission.unanswered).toEqual(submission.answers[2]);
    expect(
      taskCardSubmission({ ...edited, questions: edited.questions.slice(0, 2) }).unanswered,
    ).toBeUndefined();
  });
});

describe("task plan Markdown", () => {
  it("retains card sections and creates usable links for code references", () => {
    const labels = {
      scope: "范围",
      nonGoals: "不做",
      codeAnchors: "代码锚点",
      acceptance: "验收标准",
    };
    const input = {
      ...card,
      title: "任务筛选",
      goal: "## 目标\n\n保留 **原有顺序**。",
      codeAnchors: [{ path: "src/ui [draft].tsx", line: 42, note: "侧栏入口" }],
    };
    const result = taskPlanMarkdown(input, labels);
    expect(result.markdown).toContain("# 任务筛选\n\n## 目标\n\n保留 **原有顺序**。");
    expect(result.markdown).toContain("## 范围\n\n- Original scope");
    expect(result.markdown).toContain("## 不做\n\n- Original non-goal");
    expect(result.markdown).toContain(
      "[src/ui \\[draft\\].tsx:42](src/ui%20%5Bdraft%5D.tsx#L42) 侧栏入口",
    );
    expect(result.markdown).toContain("## 验收标准\n\n- Original acceptance");
    expect(result.long).toBe(false);
    expect(taskPlanMarkdown({ ...input, goal: "长".repeat(901) }, labels).long).toBe(true);
    const compact = { ...input, scope: [], nonGoals: [], codeAnchors: [], acceptance: ["通过"] };
    const goal = (count: number) => Array.from({ length: count }, () => "检查筛选").join("\n\n");
    // The acceptance heading and item are two non-empty lines; blank lines do not count.
    expect(taskPlanMarkdown({ ...compact, goal: goal(12) }, labels).long).toBe(false);
    expect(taskPlanMarkdown({ ...compact, goal: goal(13) }, labels).long).toBe(true);
  });

  it("quotes every selected line before the user's question", () => {
    expect(taskPlanQuote("  第一行\n第二行  ", "  为什么？  ")).toBe(
      "> 第一行\n> 第二行\n\n为什么？",
    );
    expect(taskPlanQuote("保持顺序", "")).toBe("> 保持顺序\n\n");
  });
});

describe("task loop status presentation", () => {
  it("orders attention colors and gives checking its violet priority", () => {
    const badge = run().badge;
    const colors = ["amber", "blue", "violet", "green", "none"] as const;
    expect(colors.map((color) => taskLoopPriority(run({ badge: { ...badge, color } })))).toEqual([
      0, 1, 2, 3, 4,
    ]);
    const checking = run({ phase: "checking", badge: { ...badge, color: "amber" } });
    expect(taskLoopColor(checking)).toBe("violet");
    expect(taskLoopPriority(checking)).toBe(2);
  });

  it("keeps completed runs green while collapsing their source history", () => {
    const completed = run({
      phase: "completed",
      badge: { ...run().badge, color: "green" },
    });
    expect(taskLoopColor(completed)).toBe("green");
    expect(taskLoopPriority(completed)).toBe(3);
    expect(taskLoopHistoryCutoff(completed)).toBe(through);
  });
});
