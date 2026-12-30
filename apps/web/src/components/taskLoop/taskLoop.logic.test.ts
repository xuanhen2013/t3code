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
  TaskLoopReviewFinding,
  TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import {
  answerTaskQuestion,
  editTaskCard,
  taskCardSubmission,
  taskLoopAcceptsGuidance,
  taskLoopIsRunning,
  taskLoopRecipe,
  taskLoopReview,
  taskLoopReviewResponse,
  taskLoopTargets,
  taskPlanMarkdown,
  taskPlanQuote,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import {
  compileResolvedKeybindingsConfig,
  DEFAULT_RESOLVED_KEYBINDINGS,
} from "@t3tools/shared/keybindings";

import { isChallengeShortcut, taskLoopStartAction } from "./taskLoop.logic";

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
    ["", false, "launch", null],
    [" \n ", false, "challenge", null],
    ["", true, "launch", null],
    ["  ", true, "challenge", "challenge"],
    ["  requirement  ", false, "launch", "launch"],
    ["requirement", true, "challenge", "challenge"],
    [`  ${"x".repeat(24_000)}  `, false, "launch", "launch"],
    ["x".repeat(24_000), true, "challenge", "challenge"],
    ["x".repeat(24_001), true, "challenge", "too-long"],
    ["", false, "review_changes", "review_changes"],
    ["  ", true, "review_changes", "review_changes"],
    ["review note", false, "review_changes", "review_changes"],
    ["x".repeat(24_000), true, "review_changes", "review_changes"],
    ["x".repeat(24_001), false, "review_changes", "too-long"],
  ] as const)(
    "routes draft and history to the correct entry",
    (draft, hasHistory, mode, expected) => {
      expect(taskLoopStartAction(draft, hasHistory, mode)).toBe(expected);
    },
  );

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
      reviewerPresetIds: ["default-review"],
      reviewMode: "auto",
      useWorktree: true,
      deliveryTarget: "pull_request",
    });

    const remembered: TaskLoopConfig = {
      developerPresetId: "remembered",
      reviewerPresetId: "remembered",
      reviewerPresetIds: ["remembered"],
      reviewMode: "manual",
      useWorktree: true,
      deliveryTarget: "local_commit",
    };
    expect(taskLoopRecipe({ ...input, remembered })).toEqual(remembered);
    const overrides = { reviewerPresetIds: ["override", "removed", "remembered"] };
    expect(taskLoopRecipe({ ...input, remembered, overrides })).toMatchObject({
      reviewerPresetId: "override",
      reviewerPresetIds: ["override", "remembered"],
    });
    expect(
      taskLoopRecipe({ ...input, remembered, overrides, locked: new Set(["reviewerPresetIds"]) }),
    ).toMatchObject({
      reviewerPresetId: "default-review",
      reviewerPresetIds: ["default-review"],
    });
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
      reviewerPresetIds: [],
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
      reviewerPresetIds: ["default-review"],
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
  it("recognizes active execution and stops marking paused or finished runs as running", () => {
    for (const phase of ["developing", "checking", "reviewing", "delivering"] as const) {
      expect(taskLoopIsRunning(run({ phase })), phase).toBe(true);
    }
    for (const phase of [
      "awaiting_card",
      "awaiting_decision",
      "paused",
      "failed",
      "completed",
      "cancelled",
    ] as const) {
      expect(taskLoopIsRunning(run({ phase })), phase).toBe(false);
    }
  });

  it("accepts composer guidance only at an interactive review stop", () => {
    for (const code of ["review_decision", "manual_review", "circuit_breaker"] as const) {
      expect(
        taskLoopAcceptsGuidance(run({ phase: "awaiting_decision", statusReason: { code } })),
      ).toBe(true);
      expect(taskLoopAcceptsGuidance(run({ phase: "paused", statusReason: { code } }))).toBe(false);
    }
    expect(
      taskLoopAcceptsGuidance(
        run({ phase: "awaiting_decision", statusReason: { code: "test_protected" } }),
      ),
    ).toBe(false);
  });
});

describe("task loop review decisions", () => {
  const snapshot = {
    id: "candidate-2",
    round: 2,
    baseSha: "a".repeat(40),
    headSha: "b".repeat(40),
    treeOid: "c".repeat(40),
    diffDigest: "d".repeat(64),
    changedPaths: ["src/filter.ts"],
    truncated: false,
    createdAt: timestamp,
  };
  const finding = (overrides: Partial<TaskLoopReviewFinding> = {}): TaskLoopReviewFinding => ({
    id: "defect",
    kind: "defect",
    severity: "high",
    path: "src/filter.ts",
    side: "new",
    line: 3,
    title: "丢失筛选条件",
    reason: "状态筛选覆盖了项目筛选。",
    impact: "用户无法找到原有对话。",
    round: 2,
    snapshotId: snapshot.id,
    cardRevision: 1,
    reviewerSelection: { instanceId: ProviderInstanceId.make("codex"), model: "reviewer" },
    disposition: "open",
    ...overrides,
  });
  const check = (id: string, snapshotId: string, passed: boolean) => ({
    id,
    name: "Web tests",
    command: "pnpm test",
    snapshotId,
    round: snapshotId === snapshot.id ? 2 : 1,
    exitCode: passed ? 0 : 1,
    timedOut: false,
    passed,
    durationMs: 1200,
    outputTail: passed ? "ok" : "失败日志",
  });
  const decision = finding({
    id: "decision",
    kind: "decision",
    severity: "low",
    title: "选择筛选策略",
    optionA: "组合现有筛选",
    optionB: "替换现有筛选",
  });
  const defect = finding();
  const low = finding({ id: "low", severity: "low", title: "提示文本可以更清楚" });
  const review = (overrides: Partial<TaskLoopRun> = {}) =>
    run({
      phase: "awaiting_decision",
      statusReason: { code: "review_decision" },
      badge: { color: "amber", needsAttention: true, round: 2, maxRounds: 3 },
      latestSnapshot: snapshot,
      localChecks: [check("current", snapshot.id, true)],
      findings: [decision, defect, low],
      ...overrides,
    });

  it("separates current checks and blockers from low findings and earlier rounds", () => {
    const oldCheck = check("old", "candidate-1", false);
    const oldFinding = finding({ id: "old", snapshotId: "candidate-1", round: 1 });
    const resolved = finding({
      id: "resolved",
      snapshotId: "candidate-1",
      round: 1,
      disposition: "resolved",
      resolvedInRound: 2,
    });
    const current = review({
      localChecks: [oldCheck, check("current", snapshot.id, true)],
      findings: [oldFinding, resolved, decision, defect, low],
    });
    const result = taskLoopReview(current);
    expect(result.checks.map((item) => item.id)).toEqual(["current"]);
    expect(result.historyChecks.map((item) => item.id)).toEqual(["old"]);
    expect(result.checksPassed).toBe(true);
    expect(result.blockers.map((item) => item.id)).toEqual(["decision", "defect"]);
    expect(result.low.map((item) => item.id)).toEqual(["low"]);
    expect(result.history.map((item) => item.id)).toContain("old");
    expect(result.resolved).toBe(1);
    expect(taskLoopReview(review({ localChecks: [oldCheck] })).checksPassed).toBe(false);
    expect(
      taskLoopReview(
        review({
          localChecks: [check("current", snapshot.id, true), check("failed", snapshot.id, false)],
        }),
      ).checksPassed,
    ).toBe(false);
  });

  it("requires each decision and fixes the current snapshot's other blockers", () => {
    const current = review();
    expect(taskLoopReviewResponse(current, "fix_selected", new Map(), "保留旧筛选")).toBeNull();
    expect(
      taskLoopReviewResponse(current, "proceed_delivery", new Map(), "用户同意交付"),
    ).toBeNull();
    for (const disposition of ["choose_a", "choose_b"] as const) {
      const choices = new Map([[decision.id, disposition]]);
      expect(
        taskLoopReviewResponse(current, "proceed_delivery", choices, "用户同意交付"),
      ).toBeNull();
      expect(taskLoopReviewResponse(current, "fix_selected", choices, "保留旧筛选")).toMatchObject({
        kind: "review_response",
        snapshotId: snapshot.id,
        action: "fix_selected",
        userGuidance: "保留旧筛选",
        dispositions: expect.arrayContaining([
          { findingId: decision.id, disposition },
          { findingId: defect.id, disposition: "fix" },
        ]),
      });
    }
  });

  it("ignores blockers with a delivery note only after current checks pass", () => {
    const current = review({ statusReason: { code: "manual_review" }, findings: [defect] });
    expect(taskLoopReviewResponse(current, "proceed_delivery", new Map(), "  ")).toBeNull();
    expect(
      taskLoopReviewResponse(current, "proceed_delivery", new Map(), "需求明确允许"),
    ).toMatchObject({
      kind: "review_response",
      snapshotId: snapshot.id,
      action: "proceed_delivery",
      dispositions: [{ findingId: defect.id, disposition: "ignore", note: "需求明确允许" }],
    });
    expect(
      taskLoopReviewResponse(
        { ...current, localChecks: [check("failed", snapshot.id, false)] },
        "proceed_delivery",
        new Map(),
        "需求明确允许",
      ),
    ).toBeNull();
  });

  it("requires guidance for a circuit-breaker repair and still permits stopping", () => {
    const current = review({ statusReason: { code: "circuit_breaker" }, findings: [defect] });
    const choices = new Map();
    expect(taskLoopReviewResponse(current, "fix_selected", choices, "  ")).toBeNull();
    expect(taskLoopReviewResponse(current, "fix_selected", choices, "保留旧筛选")).toMatchObject({
      kind: "review_response",
      snapshotId: snapshot.id,
      action: "fix_selected",
      userGuidance: "保留旧筛选",
    });
    expect(taskLoopReviewResponse(current, "stop_here", new Map())).toMatchObject({
      kind: "review_response",
      snapshotId: snapshot.id,
      action: "stop_here",
    });
    const decisionOnly = review({
      statusReason: { code: "circuit_breaker" },
      findings: [decision],
    });
    const selected = new Map([[decision.id, "choose_a" as const]]);
    expect(taskLoopReviewResponse(decisionOnly, "fix_selected", selected)).toBeNull();
    expect(
      taskLoopReviewResponse(decisionOnly, "fix_selected", selected, "按方案 A 继续"),
    ).toMatchObject({
      userGuidance: "按方案 A 继续",
      dispositions: [{ findingId: decision.id, disposition: "choose_a" }],
    });
  });
});
