import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  CommandId,
  EventId,
  MessageId,
  NodeId,
  ProviderSessionId,
  RuntimeRequestId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type {
  ReviewDiffFileContentsInput,
  ReviewDiffPreviewInput,
} from "@t3tools/contracts/review";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import {
  TaskLoopError,
  type TaskLoopChallengeInput,
  type TaskLoopResolveDecisionInput,
  type TaskLoopReviewFinding,
  type TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import { setLocale } from "gt-react";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import "~/components/ChatView";
import { DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { selectThreadDiffPanelSelection, useDiffPanelStore } from "~/diffPanelStore";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { serverEnvironment } from "~/state/server";
import { environmentThreadDetails, environmentThreadShells } from "~/state/threads";
import { chatGitStatusAtom, vcsEnvironment } from "~/state/vcs";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  acceptEmptyThreadLaunch,
  answerRpc,
  coldClaudeThread,
  dispatchedCommands,
  installFakeEnvironment,
  pushThreadEvent,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
import { act } from "../../test/render";
import {
  developerPreset,
  historyThrough,
  installTaskLoops,
  reviewerPreset,
  taskCard,
  taskLoopRun,
} from "../../test/taskLoopEnvironment";

// The wire is faked; ChatView, Sidebar, DiffPanel and the task-loop atoms are real.
// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- A fake connection is required to test the real app without starting a server.
vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

const conversationQuestions = [
  "我想在侧栏按任务状态筛选对话，同时保留现有的项目筛选。",
  "请保留线程排序，并让手机上也能方便地切换。",
];
const conversationAnswers = [
  "我会先检查侧栏筛选和任务状态的实现，再整理兼容方案。",
  "已核对现有侧栏：可以组合筛选条件，旧线程仍会出现在「全部」中。",
];

function chineseThread(id: string, title: string, turns = 2): FakeThread {
  const thread = threadWithHistory(id, turns);
  return {
    ...thread,
    title,
    items: thread.items.map((item, index) =>
      item.type === "user_message"
        ? {
            ...item,
            text: conversationQuestions[Math.floor(index / 2) % conversationQuestions.length]!,
          }
        : item.type === "assistant_message"
          ? {
              ...item,
              text: conversationAnswers[Math.floor(index / 2) % conversationAnswers.length]!,
            }
          : item,
    ),
  };
}

const internalInstruction = "实现周报预览与下载入口，只改 web/reports 目录。";

function executionThread(
  id: string,
  title: string,
  activity: string,
  running = true,
  instruction = internalInstruction,
  modelSelection?: FakeThread["modelSelection"],
): FakeThread {
  const thread = threadWithHistory(id, 1, modelSelection);
  const first = thread.items[0]!;
  if (first.type !== "user_message") throw new Error("Missing execution instruction");
  const tool = {
    ...first,
    id: TurnItemId.make(`${id}-tool`),
    type: "command_execution" as const,
    ordinal: 1,
    input: "rg -n 'preview|permission' web/reports",
    output: "web/reports/preview.tsx: 检查预览权限",
    exitCode: 0,
  };
  return {
    ...thread,
    title,
    runs: thread.runs.map((run) =>
      running ? { ...run, status: "running" as const, completedAt: null } : run,
    ),
    items: [
      { ...first, text: instruction },
      tool,
      ...thread.items.slice(1).map((item) =>
        item.type === "assistant_message"
          ? {
              ...item,
              ordinal: 2,
              text: activity,
              streaming: running,
              ...(running ? { status: "running" as const, completedAt: null } : {}),
            }
          : item,
      ),
    ],
  };
}

function updateExecutionActivity(thread: FakeThread, text: string, event = "activity-update") {
  const item = thread.items.find((entry) => entry.type === "assistant_message");
  if (!item || item.type !== "assistant_message") throw new Error("Missing assistant message");
  pushThreadEvent({
    id: EventId.make(`${thread.id}-${event}`),
    type: "turn-item.updated",
    threadId: thread.id,
    occurredAt: item.updatedAt,
    payload: { ...item, text },
  });
}

function withReportFileChange(thread: FakeThread): FakeThread {
  const first = thread.items[0]!;
  if (first.type !== "user_message") throw new Error("Missing execution instruction");
  const path = "/workspace/web/web/reports/preview.tsx";
  const fileChange = {
    ...first,
    id: TurnItemId.make(`${thread.id}-file-change`),
    type: "file_change" as const,
    ordinal: 2,
    fileName: path,
    additions: 1,
    deletions: 1,
    diffStr: `--- ${path}\n+++ ${path}\n@@ -1 +1 @@\n-const reportAccess = false;\n+const reportAccess = 'child worktree only';\n`,
  };
  return {
    ...thread,
    worktreePath: "/workspace/web",
    items: [
      ...thread.items.slice(0, 2),
      fileChange,
      ...thread.items.slice(2).map((item) => ({ ...item, ordinal: item.ordinal + 1 })),
    ],
  };
}

const richPlanGoal = [
  "## 设计方案",
  "",
  "保持原有排序，**组合项目筛选**，让团队快速找到需要处理的任务。",
  "",
  "```ts",
  "const visible: Task[] = tasks.filter(matchesFilter);",
  "```",
  "",
  "| 筛选 | 侧栏展示 |",
  "| --- | --- |",
  "| 待拍板 | 需要用户决策的任务 |",
  "| 开发中 | 正在执行的任务 |",
  "",
  "## 边界与兼容",
  "- 与现有项目筛选叠加，不改变线程顺序。",
  "- 没有任务状态的旧线程仍显示在全部中。",
  "- 新状态暂不可识别时保留原始线程入口。",
  "",
  "## 交付与验证",
  "- 检查桌面与窄屏下的筛选操作。",
  "- 验证切换筛选后仍可打开原对话。",
  "- 保留设置和普通消息发送的现有行为。",
  "",
  "回到「全部」时，所有可见任务都能找到原始对话。",
].join("\n");

const carbonPreset = { ...reviewerPreset, id: "carbon", alias: "Carbon", model: "carbon-test" };
const carbon = { instanceId: carbonPreset.providerInstanceId, model: carbonPreset.model };
const opus = { instanceId: reviewerPreset.providerInstanceId, model: reviewerPreset.model };
const reviewPath = "src/task-filter.ts";
const protectedPath = "src/task-filter.test.ts";
const candidate = {
  id: "candidate-2",
  round: 2,
  baseSha: "a".repeat(40),
  headSha: "b".repeat(40),
  treeOid: "c".repeat(40),
  diffDigest: "d".repeat(64),
  changedPaths: [reviewPath, protectedPath],
  truncated: false,
  createdAt: "2026-11-01T00:00:00.000Z",
};
const reviewCheck = (overrides: Partial<NonNullable<TaskLoopRun["localChecks"]>[number]> = {}) => ({
  id: "web-tests-2",
  name: "Web 测试",
  command: "pnpm --filter web test",
  snapshotId: candidate.id,
  round: 2,
  exitCode: 0,
  timedOut: false,
  passed: true,
  durationMs: 2350,
  outputTail: "全部检查通过",
  ...overrides,
});
const reviewFinding = (overrides: Partial<TaskLoopReviewFinding> = {}): TaskLoopReviewFinding => ({
  id: "finding-defect",
  kind: "defect",
  severity: "high",
  path: reviewPath,
  side: "new",
  line: 3,
  title: "项目筛选被状态筛选覆盖",
  reason: "新逻辑只保留状态条件，没有组合已有项目条件。",
  impact: "用户切换状态后会看到不属于当前项目的对话。",
  round: 2,
  snapshotId: candidate.id,
  cardRevision: 1,
  reviewerSelection: { instanceId: reviewerPreset.providerInstanceId, model: reviewerPreset.model },
  disposition: "open",
  ...overrides,
});
const reviewFindings = [
  reviewFinding({
    id: "finding-decision",
    kind: "decision",
    severity: "medium",
    line: 2,
    title: "如何处理旧筛选条件？",
    reason: "组合筛选会保留现有行为，替换筛选则更简单。",
    impact: "不同选择会改变用户查找对话的方式。",
    optionA: "组合项目筛选与状态筛选",
    optionB: "只使用新的状态筛选",
  }),
  reviewFinding({ side: "old", line: 2 }),
  reviewFinding({
    id: "finding-drift",
    kind: "drift",
    severity: "medium",
    line: 4,
    title: "旧线程未保留在全部列表",
    reason: "没有状态的线程被排除。",
    impact: "旧对话可能暂时无法找到。",
    taskAnchor: "验收：旧线程仍显示在全部列表",
  }),
  reviewFinding({
    id: "finding-low",
    severity: "low",
    line: 5,
    title: "空列表提示可以更清楚",
    reason: "当前提示未说明筛选条件。",
    impact: "用户可能误以为没有对话。",
  }),
];
const testProtection = {
  id: "protected-test",
  path: protectedPath,
  kind: "skipped_test" as const,
  summary: "已有测试被跳过，无法确认筛选行为。",
  line: 1,
  revertible: true,
};
const reviewDiffFiles = [
  {
    path: reviewPath,
    oldContents: "export function visible(tasks) {\n  return tasks.filter(matchesProject);\n}\n",
    newContents:
      "export function visible(tasks) {\n  const status = selectedStatus();\n  const filtered = tasks.filter(matchesStatus(status));\n  const current = filtered.filter(hasStatus);\n  return current;\n}\n",
  },
  {
    path: protectedPath,
    oldContents: "test('组合筛选', () => {\n  expect(visible(tasks)).toEqual(expected);\n});\n",
    newContents:
      "test.skip('组合筛选', () => {\n  expect(visible(tasks)).toEqual(expected);\n});\n",
  },
];
const reviewDiff = reviewDiffFiles
  .map(({ path, oldContents, newContents }) => {
    const oldLines = oldContents.trimEnd().split("\n");
    const newLines = newContents.trimEnd().split("\n");
    return [
      `diff --git a/${path} b/${path}`,
      `--- a/${path}`,
      `+++ b/${path}`,
      `@@ -1,${oldLines.length} +1,${newLines.length} @@`,
      ...oldLines.map((line) => `-${line}`),
      ...newLines.map((line) => `+${line}`),
      "",
    ].join("\n");
  })
  .join("");

function installDiffFixture(
  isGit = true,
  review = false,
  hasWorkingTreeChanges = isGit,
  aheadCount = 0,
) {
  const stack = new DisposableStack();
  const previews: ReviewDiffPreviewInput[] = [];
  stack.use(
    answerRpc(WS_METHODS.subscribeVcsStatus, ({ cwd }: { cwd: string }) =>
      Stream.concat(
        Stream.make({
          _tag: "snapshot" as const,
          local: {
            isRepo: isGit,
            hasPrimaryRemote: false,
            isDefaultRef: false,
            refName: isGit ? "task/closed-loop" : null,
            hasWorkingTreeChanges,
            workingTree: { rootPath: cwd, files: [], insertions: 2, deletions: 1 },
          },
          remote: {
            hasUpstream: aheadCount > 0,
            aheadCount,
            aheadOfDefaultCount: aheadCount,
            behindCount: 0,
            pr: null,
          },
        }),
        Stream.never,
      ),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.vcsListRefs, () =>
      Effect.succeed({
        refs: [],
        isRepo: isGit,
        hasPrimaryRemote: false,
        nextCursor: null,
        totalCount: 0,
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.reviewGetDiffPreview, (input: ReviewDiffPreviewInput) =>
      Effect.sync(() => {
        previews.push(input);
        const path =
          input.cwd === "/workspace/report-child-diff"
            ? "src/integrated-report.ts"
            : [
                  "/workspace/execution",
                  "/workspace/fallback-execution",
                  "/workspace/plan-sync-execution",
                ].includes(input.cwd)
              ? "src/execution-only.ts"
              : "src/source-only.ts";
        return {
          cwd: input.cwd,
          generatedAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
          sources:
            !isGit || (!hasWorkingTreeChanges && aheadCount === 0)
              ? []
              : [
                  {
                    id: "branch",
                    kind: "branch-range" as const,
                    title: "任务分支变更",
                    baseRef: "main",
                    headRef: "task/closed-loop",
                    diff: review
                      ? reviewDiff
                      : `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n-const filter = 'all';\n+const filter = 'attention';\n+showTaskLoop(filter);\n`,
                    diffHash: "fixture-diff",
                    truncated: false,
                    files: review
                      ? reviewDiffFiles.map((file) => ({
                          path: file.path,
                          previousPath: null,
                          changeType: "change" as const,
                          additions: file.newContents.trimEnd().split("\n").length,
                          deletions: file.oldContents.trimEnd().split("\n").length,
                        }))
                      : [
                          {
                            path,
                            previousPath: null,
                            changeType: "change" as const,
                            additions: 2,
                            deletions: 1,
                          },
                        ],
                  },
                ],
        };
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.reviewGetDiffFileContents, (input: ReviewDiffFileContentsInput) =>
      Effect.succeed(
        (review && reviewDiffFiles.find((file) => file.path === input.newPath)) || {
          oldContents: "const filter = 'all';\n",
          newContents: "const filter = 'attention';\nshowTaskLoop(filter);\n",
        },
      ),
    ),
  );
  return { previews, [Symbol.dispose]: () => stack.dispose() };
}

async function mount(options: {
  path: string;
  threads: ReadonlyArray<FakeThread>;
  runs?: ReadonlyArray<TaskLoopRun>;
  width?: number;
  height?: number;
  taskLoopV1?: boolean;
  captainsEnabled?: boolean;
  providers?: readonly (typeof CODEX_PROVIDER)[];
  extraProvider?: Pick<ServerProvider, "driver" | "instanceId" | "models">;
  isGit?: boolean;
  hasWorkingTreeChanges?: boolean;
  aheadCount?: number;
  withOpus?: boolean;
  reviewDiff?: boolean;
  managedPolicy?: ServerConfig["managedPolicy"];
  requireComposerVisible?: boolean;
  draft?: { id: DraftId; threadId: ThreadId };
  challengeResult?: (
    input: typeof TaskLoopChallengeInput.Type,
    index: number,
  ) => Partial<TaskLoopRun>;
  holdRefreshedChallengeFeed?: boolean;
}) {
  await using stack = new AsyncDisposableStack();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  stack.defer(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(options.width ?? 1400, options.height ?? 900);
  if (options.reviewDiff) {
    const key = "t3code.diffHideTestFiles";
    const previous = localStorage.getItem(key);
    localStorage.removeItem(key);
    stack.defer(() => {
      if (previous === null) localStorage.removeItem(key);
      else localStorage.setItem(key, previous);
    });
  }
  const draftState = useComposerDraftStore.getState();
  const rightPanelState = useRightPanelStore.getState();
  stack.defer(() => void useComposerDraftStore.setState(draftState, true));
  stack.defer(() => void useRightPanelStore.setState(rightPanelState, true));
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const taskLoopV1 = options.taskLoopV1 !== false;
  const extra = options.extraProvider;
  const modelPresets = [
    developerPreset,
    options.withOpus
      ? { ...reviewerPreset, alias: "Gemini", model: "gemini-test" }
      : reviewerPreset,
    carbonPreset,
    ...(options.withOpus ? [{ ...reviewerPreset, id: "opus", alias: "Opus" }] : []),
  ];
  stack.use(
    installFakeEnvironment(options.threads, {
      acceptCommands: true,
      taskLoopV1,
      providers: options.providers ?? [
        CODEX_PROVIDER,
        CLAUDE_PROVIDER,
        ...(extra ? [{ ...CODEX_PROVIDER, ...extra }] : []),
      ],
      settings: {
        ...(extra
          ? { providerInstances: { [extra.instanceId]: { driver: extra.driver, enabled: true } } }
          : {}),
        captainsEnabled: options.captainsEnabled === true,
        modelPresets,
        taskLoopDefaults: {
          developerPresetId: developerPreset.id,
          reviewerPresetId: reviewerPreset.id,
          reviewMode: "auto",
        },
      },
      ...(options.managedPolicy ? { managedPolicy: options.managedPolicy } : {}),
    }),
  );
  const threadLaunches: OrchestrationV2ThreadLaunchInput[] = [];
  const taskLoops = stack.use(
    installTaskLoops(
      options.runs,
      (threadId) =>
        threadLaunches.some(
          (input) => input.threadId === threadId && input.initialMessage === undefined,
        ),
      options.challengeResult,
      options.holdRefreshedChallengeFeed,
      options.hasWorkingTreeChanges === false && (options.aheadCount ?? 0) > 0
        ? "branch"
        : "working_tree",
    ),
  );
  const diff = stack.use(
    installDiffFixture(
      options.isGit,
      options.reviewDiff,
      options.hasWorkingTreeChanges,
      options.aheadCount,
    ),
  );
  stack.use(
    answerRpc(ORCHESTRATION_V2_WS_METHODS.launchThread, (input: OrchestrationV2ThreadLaunchInput) =>
      Effect.suspend(() => {
        threadLaunches.push(input);
        return input.initialMessage
          ? Effect.never
          : Effect.sync(() => acceptEmptyThreadLaunch(input));
      }),
    ),
  );
  if (options.draft) {
    useComposerDraftStore
      .getState()
      .setProjectDraftThreadId(scopeProjectRef(ENVIRONMENT_ID, PROJECT_ID), options.draft.id, {
        threadId: options.draft.threadId,
        envMode: "local",
      });
  }
  const app = stack.use(await openApp(options.path));
  await setLocale("zh");
  stack.defer(() => setLocale("en"));
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(serverEnvironment.taskLoopAvailableAtom(ENVIRONMENT_ID))).toBe(
      taskLoopV1,
    ),
  );
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.managedPolicy,
    ).toEqual(options.managedPolicy),
  );
  await vi.waitFor(() =>
    expect(
      appAtomRegistry.get(serverEnvironment.configValueAtom(ENVIRONMENT_ID))?.settings.modelPresets,
    ).toEqual(modelPresets),
  );
  if (taskLoopV1) {
    await vi.waitFor(() =>
      expect(appAtomRegistry.get(serverEnvironment.taskLoopRunsAtom(ENVIRONMENT_ID))).toEqual(
        options.runs ?? [],
      ),
    );
  }
  if (options.requireComposerVisible !== false) {
    await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  }
  return { app: stack.move(), router: app.router, taskLoops, diff, threadLaunches };
}

async function typeDraft(text: string) {
  await page.getByTestId("composer-editor").click();
  await cdp().send("Input.insertText", { text });
}

async function openTaskLoopMenu() {
  await page.getByRole("button", { name: "任务流", exact: true }).click();
}

async function openTaskLoopSettings() {
  await openTaskLoopMenu();
  await page.getByRole("menuitem", { name: "默认模型与规则", exact: true }).click();
}

async function expectMenuItemEnabled(item: { element: () => Element }, enabled: boolean) {
  await vi.waitFor(() => {
    const element = item.element();
    const disabled =
      element.getAttribute("aria-disabled") === "true" || element.hasAttribute("data-disabled");
    expect(disabled).toBe(!enabled);
  });
}

async function expectSubmenuClosed(item: { element: () => Element }) {
  await vi.waitFor(() => {
    const element = item.element();
    expect(element.hasAttribute("data-popup-open")).toBe(false);
    expect([null, "false"]).toContain(element.getAttribute("aria-expanded"));
    expect(element.getAttribute("aria-haspopup")).toMatch(/^(menu|true)$/);
  });
}

async function expectWorkingTreeStatus(cwd: string, hasWorkingTreeChanges: boolean) {
  const status = chatGitStatusAtom(
    vcsEnvironment.status({ environmentId: ENVIRONMENT_ID, input: { cwd } }),
  );
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(status)?.hasWorkingTreeChanges).toBe(hasWorkingTreeChanges),
  );
}

function expectNoOrdinaryMessage(
  launches: ReadonlyArray<OrchestrationV2ThreadLaunchInput>,
  threadId: ThreadId,
) {
  expect(launches).toHaveLength(1);
  expect(launches[0]?.threadId).toBe(threadId);
  expect(launches[0]?.initialMessage).toBeUndefined();
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(0);
}

function expectNoHorizontalOverflow() {
  expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(window.innerWidth + 1);
  for (const id of [
    "task-loop-control",
    "task-loop-challenge",
    "task-loop-plan-card",
    "task-loop-plan-panel",
    "task-loop-progress",
    "task-loop-review",
    "task-loop-filters",
  ]) {
    const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (element)
      expect(element.scrollWidth, `${id} overflows`).toBeLessThanOrEqual(element.clientWidth + 1);
  }
}

function expectWithinViewport(element: Element) {
  const bounds = element.getBoundingClientRect();
  expect(bounds.left).toBeGreaterThanOrEqual(-1);
  expect(bounds.right).toBeLessThanOrEqual(window.innerWidth + 1);
  expect(bounds.top).toBeGreaterThanOrEqual(-1);
  expect(bounds.bottom).toBeLessThanOrEqual(window.innerHeight + 1);
}

function progressToggle(progress: Element) {
  const statuses = progress.querySelectorAll<HTMLElement>('[role="status"]');
  expect(statuses).toHaveLength(1);
  const toggle = statuses[0]!.closest<HTMLButtonElement>("button[aria-expanded]");
  expect(toggle).not.toBeNull();
  return toggle!;
}

function expectExpandedProgress(progress: Element) {
  expect(progressToggle(progress).getAttribute("aria-expanded")).toBe("true");
  const list = Array.from(progress.querySelectorAll("ol")).find(
    (item) => item.querySelectorAll(":scope > li").length === 5,
  );
  expect(list).toBeDefined();
  const steps = Array.from(list!.querySelectorAll(":scope > li"));
  for (const [index, label] of [
    "方案",
    "开发",
    "测试保护与本地检查",
    "独立交叉审查",
    "交付",
  ].entries()) {
    expect(steps[index]!.textContent).toContain(label);
  }
}

function progressStep(progress: Element, index: number) {
  const list = Array.from(progress.querySelectorAll("ol")).find(
    (item) => item.querySelectorAll(":scope > li").length === 5,
  );
  expect(list).toBeDefined();
  return list!.querySelectorAll(":scope > li")[index]!;
}

function expectCollapsedProgress(progress: Element) {
  expect(progressToggle(progress).getAttribute("aria-expanded")).toBe("false");
  expect(progress.querySelectorAll("ol > li")).toHaveLength(0);
}

async function captureProgress(name: string) {
  await document.fonts.ready;
  expectNoHorizontalOverflow();
  await page.screenshot({
    path: `../../../../.t3/task-loop-ui/m2-progress/${name}.png`,
    animations: "disabled",
  });
}

// Drag across a real text range so Chromium creates the native selection observed by the toolbar.
async function selectPlanText(root: Element, text: string, options?: { scroll?: boolean }) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null = walker.nextNode();
  while (node && !node.textContent?.includes(text)) node = walker.nextNode();
  expect(node, `Markdown contains ${text}`).not.toBeNull();
  const start = node!.textContent!.indexOf(text);
  if (options?.scroll !== false)
    node!.parentElement!.scrollIntoView({ block: "center", inline: "nearest" });
  const range = document.createRange();
  range.setStart(node!, start);
  range.setEnd(node!, start + text.length);
  const first = range.cloneRange();
  first.setEnd(node!, start + 1);
  const last = range.cloneRange();
  last.setStart(node!, start + text.length - 1);
  const from = first.getBoundingClientRect();
  const to = last.getBoundingClientRect();
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const mouse = (
    type: "mousePressed" | "mouseMoved" | "mouseReleased",
    x: number,
    y: number,
    buttons: number,
  ) =>
    cdp().send("Input.dispatchMouseEvent", {
      type,
      x: frame.left + x,
      y: frame.top + y,
      button: "left",
      buttons,
      clickCount: 1,
    });
  await mouse("mousePressed", from.left + 1, (from.top + from.bottom) / 2, 1);
  await mouse("mouseMoved", to.right - 1, (to.top + to.bottom) / 2, 1);
  await mouse("mouseReleased", to.right - 1, (to.top + to.bottom) / 2, 0);
  await vi.waitFor(() => expect(window.getSelection()?.toString()).toBe(text));
  await expect.element(page.getByRole("button", { name: "引用追问" })).toBeVisible();
  await expect.element(page.getByRole("button", { name: "标注提问" })).toBeVisible();
}

async function clearComposer() {
  const composer = page.getByTestId("composer-editor");
  await composer.click();
  await userEvent.keyboard("{ControlOrMeta>}a{/ControlOrMeta}{Backspace}");
}

async function expectTextContaining(
  locator: { element: () => Element },
  text: string,
  present = true,
) {
  await vi.waitFor(() => {
    const content = locator.element().textContent ?? "";
    if (present) expect(content).toContain(text);
    else expect(content).not.toContain(text);
  });
}

function expectSlimReview(review: Element) {
  expect(review.querySelectorAll("textarea")).toHaveLength(0);
  expect(
    Array.from(review.querySelectorAll("button")).some((button) =>
      ["修复", "忽略", "误报"].includes(button.textContent?.trim() ?? ""),
    ),
  ).toBe(false);
  const details = Array.from(review.querySelectorAll("details")).filter((item) =>
    item.querySelector(":scope > summary")?.textContent?.includes("查看详情"),
  );
  expect(details).toHaveLength(1);
  expect(details[0]?.open).toBe(false);
}

async function capture(name: string) {
  await page.screenshot({ path: `../../../../.t3/task-loop-ui/m1-5/${name}.png` });
}

// Copy these unmodified Chromium captures to /tmp/t3-m2-slim-ui after the targeted run.
async function captureSlim(name: string) {
  await page.screenshot({ path: `../../../../.t3/task-loop-ui/m2-slim/${name}.png` });
}

async function mountReview(
  id: string,
  overrides: Partial<TaskLoopRun>,
  viewport: { width?: number; height?: number } = {},
) {
  const source = { ...chineseThread(id, "侧栏任务筛选"), worktreePath: "/workspace/source" };
  const execution = {
    ...chineseThread(`${id}-execution`, "筛选任务执行", 0),
    // Preview atoms are cached by cwd across app mounts; each scenario needs its own candidate.
    worktreePath: `/workspace/${id}-execution`,
  };
  const run = taskLoopRun(source.id, {
    phase: "awaiting_decision",
    statusReason: { code: "manual_review" },
    badge: { color: "amber", needsAttention: true, round: 2, maxRounds: 2 },
    executionThreadId: execution.id,
    throughMessageId: historyThrough(source.id, 2),
    worktreePath: execution.worktreePath,
    branch: "task/sidebar-filters",
    latestSnapshot: candidate,
    localChecks: [reviewCheck()],
    findings: reviewFindings,
    questions: [],
    ...overrides,
  });
  const mounted = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, execution],
    runs: [run],
    reviewDiff: true,
    width: viewport.width ?? 1440,
    height: viewport.height ?? 900,
    requireComposerVisible: viewport.width !== 390,
  });
  return { ...mounted, source, execution, run };
}

function focusedDiffLine() {
  return (
    document.querySelector("[data-task-loop-focus]") ??
    Array.from(document.querySelectorAll("diffs-container"))
      .map((element) => element.shadowRoot?.querySelector("[data-task-loop-focus]"))
      .find(Boolean) ??
    null
  );
}

async function expectFocusedDiffLine(number: number, side: "old" | "new") {
  await vi.waitFor(() => {
    const line = focusedDiffLine();
    expect(line).not.toBeNull();
    expect(line!.getAttribute("data-line")).toBe(String(number));
    expect(
      line!.getAttribute("data-line-type") === "change-deletion" ||
        line!.closest("[data-deletions]") !== null,
    ).toBe(side === "old");
    expect(getComputedStyle(line!).boxShadow).not.toBe("none");
    const diff = line!.closest<HTMLElement>("[data-diff]");
    expect(diff).not.toBeNull();
    expect(Number(getComputedStyle(diff!).opacity)).toBe(1);
  });
}

async function expectRunPhase(
  taskLoops: ReturnType<typeof installTaskLoops>,
  run: TaskLoopRun,
  phase: TaskLoopRun["phase"],
) {
  await vi.waitFor(() =>
    expect(taskLoops.runs().find((item) => item.id === run.id)?.phase).toBe(phase),
  );
}

it("keeps the saved Antigravity thought level when reviewing a cold zero-turn draft", async () => {
  const draft = {
    id: DraftId.make("task-loop-draft-challenge"),
    threadId: ThreadId.make("task-loop-empty-challenge"),
  };
  const selection = {
    instanceId: ProviderInstanceId.make("antigravity"),
    model: "gemini-3.8-flash",
    options: [{ id: "thought_level", value: "xhigh" }],
  };
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/draft/${draft.id}`,
    draft,
    threads: [],
    extraProvider: {
      instanceId: selection.instanceId,
      driver: ProviderDriverKind.make("antigravity"),
      models: [
        {
          slug: selection.model,
          name: "Gemini Flash",
          isCustom: false,
          capabilities: { optionDescriptors: [] },
        },
      ],
    },
  });
  await using _app = app;
  useComposerDraftStore.getState().setModelSelection(draft.id, selection, { explicit: true });
  await openTaskLoopMenu();
  const review = page.getByRole("menuitem", { name: "整理方案", exact: true });
  await expectMenuItemEnabled(review, false);
  await page.getByRole("menuitem", { name: "默认模型与规则", exact: true }).click();
  await page.getByRole("combobox", { name: "开发搭档" }).click();
  await page.getByRole("option", { name: "自动（使用当前会话模型）" }).click();
  await userEvent.keyboard("{Escape}");
  await userEvent.keyboard("{Escape}");
  await typeDraft("改进侧栏任务筛选");
  await openTaskLoopMenu();
  await expectMenuItemEnabled(review, true);
  await review.click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]).toMatchObject({
    created: true,
    input: {
      sourceThreadId: draft.threadId,
      draftText: "改进侧栏任务筛选",
      config: { developerPresetId: null },
    },
  });
  expectNoOrdinaryMessage(threadLaunches, draft.threadId);
  expect(threadLaunches[0]?.modelSelection).toMatchObject(selection);
  await expect.element(page.getByTestId("task-loop-plan-card")).toBeVisible();
});

it("creates an empty thread before directly launching a zero-turn draft", async () => {
  const draft = {
    id: DraftId.make("task-loop-draft-launch"),
    threadId: ThreadId.make("task-loop-empty-launch"),
  };
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/draft/${draft.id}`,
    draft,
    threads: [],
  });
  await using _app = app;
  await typeDraft("改进侧栏任务筛选");
  await openTaskLoopMenu();
  await page.getByRole("menuitem", { name: "直接开工", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.launch[0]).toMatchObject({
    created: true,
    input: { sourceThreadId: draft.threadId, requirement: "改进侧栏任务筛选" },
  });
  expect(taskLoops.calls.challenge).toHaveLength(0);
  expectNoOrdinaryMessage(threadLaunches, draft.threadId);
});

it("renders a long Markdown plan, applies quick answers and exports the current .md", async () => {
  const thread = chineseThread("task-loop-rich-plan", "任务筛选设计");
  const patchedGoal = richPlanGoal.replace("## 设计方案", "## 设计方案\n\n**组合筛选已保留**。");
  const initial = taskLoopRun(thread.id);
  const question = initial.questions[0]!;
  const run = {
    ...initial,
    card: { ...taskCard, goal: richPlanGoal },
    questions: [
      {
        ...question,
        options: question.options.map((option) =>
          option.id === "keep" ? { ...option, cardPatch: { goal: patchedGoal } } : option,
        ),
      },
    ],
  };
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  const markdown = card.getByTestId("task-loop-markdown");
  await expect.element(card).toBeVisible();
  await expect.element(page.getByTestId("task-loop-progress")).not.toBeInTheDocument();
  await expect.element(card.getByText("需要保留已有筛选条件吗？")).toBeVisible();
  await expect.element(card.getByTestId("task-loop-confirm")).toBeVisible();
  expect(markdown.element().querySelector("strong")?.textContent).toBe("组合项目筛选");
  await expect.element(markdown.getByRole("table")).toBeVisible();
  await vi.waitFor(() => {
    const code = markdown.element().querySelector('[data-language="ts"] .chat-markdown-shiki');
    expect(code?.textContent).toContain("const visible: Task[]");
    expect(code?.getBoundingClientRect().height).toBeGreaterThan(0);
  });
  await expect
    .element(card.getByText("所有可见任务都能找到原始对话", { exact: false }))
    .not.toBeInTheDocument();
  expectNoHorizontalOverflow();
  await capture("chat-quiet-composer-zh");

  await card.getByRole("button", { name: "展开全文" }).click();
  await expect
    .element(card.getByText("所有可见任务都能找到原始对话", { exact: false }))
    .toBeVisible();
  await card.getByRole("button", { name: "收起" }).click();
  await expect
    .element(card.getByText("所有可见任务都能找到原始对话", { exact: false }))
    .not.toBeInTheDocument();
  await card.getByText("保留并组合已有筛选").click();
  await expectTextContaining(markdown, "组合筛选已保留");
  await card.getByText("替换已有筛选").click();
  await expectTextContaining(markdown, "组合筛选已保留", false);
  await card.getByText("保留并组合已有筛选").click();

  const downloadedNames: string[] = [];
  using _click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloadedNames.push(this.download);
  });
  using objectUrls = vi.spyOn(URL, "createObjectURL");
  await card.getByRole("button", { name: "更多操作" }).click();
  await page.getByText("存为 .md", { exact: true }).click();
  const blob = objectUrls.mock.calls.at(-1)?.[0];
  expect(blob).toBeInstanceOf(Blob);
  expect((blob as Blob).type).toContain("text/markdown");
  expect(await (blob as Blob).text()).toContain("**组合筛选已保留**");
  expect(downloadedNames).toHaveLength(1);
  expect(downloadedNames[0]).toMatch(/\.md$/);
});

it("saves an edited card and launches with the update response revision", async () => {
  const thread = chineseThread("task-loop-card-source", "任务筛选设计");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  await openTaskLoopMenu();
  const challenge = page.getByRole("menuitem", { name: "整理方案", exact: true });
  await expect.element(challenge).toBeVisible();
  await challenge.click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card).toBeVisible();
  expect(card.element().textContent).not.toContain("·");
  await card.getByText("保留并组合已有筛选").click();
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  const title = card.getByRole("textbox", { name: "标题" });
  const goal = card.getByRole("textbox", { name: "任务详情" });
  await userEvent.fill(title, "按任务状态筛选侧栏线程");
  const selected = `${taskCard.goal}\n保留已有的项目筛选条件。`;
  expect(card.element().querySelectorAll("textarea")).toHaveLength(0);
  await vi.waitFor(() => expect(goal.element().textContent).toBe(selected));
  const acceptance = Array.from({ length: 16 }, (_, index) => `项目 ${index} 的筛选结果正确`);
  const contracts = Array.from({ length: 16 }, (_, i) => `  project_${i}: boolean`);
  const edited = `${selected}\n\n接口约定\n${contracts.join("\n")}\n\n示例数据\n`.padEnd(
    24_000,
    "x",
  );
  await userEvent.fill(goal, edited);
  await userEvent.fill(card.getByRole("textbox", { name: "验收标准" }), acceptance.join("\n"));
  expect(getComputedStyle(goal.element()).resize).toBe("none");
  expect(goal.element().scrollHeight).toBeGreaterThan(goal.element().clientHeight);
  await card.getByRole("button", { name: "保存", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.update).toHaveLength(1));
  expect(taskLoops.calls.update[0]).toMatchObject({
    runId: taskLoops.calls.challenge[0]?.runId,
    expectedRevision: 2,
    card: { title: "按任务状态筛选侧栏线程", goal: edited, scope: [], acceptance },
    answers: [{ id: "scope", selectedOptionId: "keep" }],
  });
  await expect.element(card.getByText("按任务状态筛选侧栏线程", { exact: true })).toBeVisible();
  await expect.element(card.getByRole("combobox", { name: "审查模式" })).not.toBeInTheDocument();
  await card.getByRole("button", { name: "高级设置" }).click();
  await page.getByRole("combobox", { name: "审查模式" }).click();
  await page.getByRole("option", { name: "每轮先停" }).click();
  await card.getByRole("button", { name: "高级设置" }).click();
  await card.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.update[1]).toMatchObject({
    expectedRevision: 3,
    config: { reviewMode: "manual" },
  });
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({
    runId: taskLoops.calls.challenge[0]?.runId,
    expectedRevision: 4,
  });
  expect(taskLoops.calls.order).toEqual(["challenge", "update", "update", "launch"]);
});

it("shares plan edits, quotes and annotations across chat and the full-height panel", async () => {
  const source = {
    ...chineseThread("task-loop-plan-sync", "筛选方案协作"),
    worktreePath: "/workspace/source",
  };
  const execution = {
    ...chineseThread(`${source.id}-execution`, "执行方案", 0),
    worktreePath: "/workspace/plan-sync-execution",
  };
  const run = taskLoopRun(source.id, {
    throughMessageId: historyThrough(source.id, 2),
    card: {
      ...taskCard,
      goal: richPlanGoal,
      codeAnchors: [
        { path: "apps/web/src/components/Sidebar.tsx", line: 42, note: "任务列表与筛选入口" },
      ],
    },
  });
  const { app, taskLoops, diff } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, execution],
    runs: [run],
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  await card.getByRole("button", { name: "右侧细看" }).click();
  const panel = page.getByTestId("task-loop-plan-panel");
  await expect.element(panel).toBeVisible();
  await expect.element(card).toBeVisible();
  expect(panel.element().getBoundingClientRect().height).toBeGreaterThan(window.innerHeight * 0.65);
  await expect.element(card.getByRole("button", { name: "高级设置" })).toBeVisible();
  await expect.element(card.getByRole("combobox", { name: "开发搭档" })).not.toBeInTheDocument();
  const footer = panel.element().querySelector("footer")!;
  const scrollArea = footer.previousElementSibling!;
  expect(
    footer.getBoundingClientRect().top - scrollArea.getBoundingClientRect().bottom,
  ).toBeGreaterThanOrEqual(24);
  const fullPlan = panel.getByTestId("task-loop-markdown");
  await expect.element(fullPlan.getByRole("table")).toBeVisible();
  await expectTextContaining(fullPlan, "所有可见任务都能找到原始对话");
  await vi.waitFor(() => {
    const code = fullPlan.element().querySelector('[data-language="ts"] .chat-markdown-shiki');
    expect(code?.textContent).toContain("const visible: Task[]");
  });

  for (const [surface, action] of [
    ["task-loop-plan-panel", "引用追问"],
    ["task-loop-plan-card", "引用追问"],
    ["task-loop-plan-card", "标注提问"],
    ["task-loop-plan-panel", "标注提问"],
  ] as const) {
    const markdown = page.getByTestId(surface).getByTestId("task-loop-markdown");
    await selectPlanText(markdown.element(), "保持原有排序");
    if (surface === "task-loop-plan-panel" && action === "引用追问") {
      const heading = markdown.getByRole("heading", { name: "设计方案" }).element();
      const selection = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
      const toolbar = page.getByRole("toolbar", { name: "选区操作" }).element();
      expect(heading.getBoundingClientRect().bottom).toBeLessThanOrEqual(selection.top);
      expect(toolbar.getBoundingClientRect().top).toBeGreaterThan(selection.bottom);
      expectWithinViewport(toolbar);
      await capture("right-plan-zh");
    }
    await page.getByRole("button", { name: action }).click();
    if (action === "标注提问") {
      const note = page.getByRole("textbox", { name: "问题或修改意见" });
      await userEvent.fill(note, "如何兼容旧线程？");
      await userEvent.keyboard("{Enter}");
    }
    const composer = page.getByTestId("composer-editor");
    await expectTextContaining(composer, "保持原有排序");
    if (action === "标注提问") await expectTextContaining(composer, "如何兼容旧线程？");
    await clearComposer();
  }

  // Selecting right below a heading near the bottom edge of the scroll viewport must fall back
  // above the selection rather than overflowing past the panel footer or covering the text.
  const panelScroll = scrollArea as HTMLElement;
  await page.viewport(1400, 480);
  try {
    const bottomHeading = fullPlan.getByRole("heading", { name: "交付与验证" }).element();
    panelScroll.scrollTop = Math.max(
      0,
      bottomHeading.getBoundingClientRect().top -
        panelScroll.getBoundingClientRect().bottom +
        panelScroll.scrollTop +
        52,
    );
    await selectPlanText(fullPlan.element(), "检查桌面与窄屏下的筛选操作", { scroll: false });
    const bottomSelection = window.getSelection()!.getRangeAt(0).getBoundingClientRect();
    const bottomToolbar = page.getByRole("toolbar", { name: "选区操作" }).element();
    const bottomToolbarRect = bottomToolbar.getBoundingClientRect();
    expect(panelScroll.getBoundingClientRect().bottom - bottomSelection.bottom).toBeLessThan(40);
    expectWithinViewport(bottomToolbar);
    expect(bottomToolbarRect.bottom).toBeLessThanOrEqual(
      panelScroll.getBoundingClientRect().bottom,
    );
    expect(bottomToolbarRect.bottom).toBeLessThanOrEqual(bottomSelection.top);
    await userEvent.keyboard("{Escape}");
  } finally {
    await page.viewport(1400, 900);
    panelScroll.scrollTop = 0;
  }

  await card.getByText("保留并组合已有筛选").click();
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  const fromChat = "## 方案\n\n从聊天修改，保持原有排序。";
  await userEvent.fill(card.getByRole("textbox", { name: "任务详情" }), fromChat);
  await vi.waitFor(() =>
    expect(panel.getByRole("textbox", { name: "任务详情" }).element().textContent).toBe(fromChat),
  );
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.update).toHaveLength(1));
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "从聊天修改");
  await expectTextContaining(panel.getByTestId("task-loop-markdown"), "从聊天修改");

  await panel.getByRole("button", { name: "编辑", exact: true }).click();
  const fromPanel = "## 方案\n\n从右侧修改，保持原有排序。";
  await userEvent.fill(panel.getByRole("textbox", { name: "任务详情" }), fromPanel);
  await vi.waitFor(() =>
    expect(card.getByRole("textbox", { name: "任务详情" }).element().textContent).toBe(fromPanel),
  );
  await card.getByRole("button", { name: "保存", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.update).toHaveLength(2));
  expect(taskLoops.calls.update.map((input) => input.expectedRevision)).toEqual([1, 2]);
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "从右侧修改");
  await expectTextContaining(panel.getByTestId("task-loop-markdown"), "从右侧修改");

  await card.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.update[2]).toMatchObject({
    expectedRevision: 3,
    card: { goal: fromPanel },
  });
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({ runId: run.id, expectedRevision: 4 });
  await vi.waitFor(() =>
    expect(diff.previews.some((input) => input.cwd === "/workspace/plan-sync-execution")).toBe(
      true,
    ),
  );
  await expect.element(page.getByText("execution-only.ts", { exact: false }).first()).toBeVisible();
  await expect.element(panel).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-history")).not.toBeInTheDocument();
  await expect.element(page.getByText(conversationQuestions[0]!).first()).toBeVisible();
  expectExpandedProgress(page.getByTestId("task-loop-progress").element());
});

it("opens the plan's code anchor at its line in the workspace preview", async () => {
  const thread = {
    ...chineseThread("task-loop-anchor", "定位筛选入口"),
    worktreePath: "/workspace/source",
  };
  const run = taskLoopRun(thread.id, {
    card: {
      ...taskCard,
      goal: richPlanGoal,
      codeAnchors: [
        { path: "apps/web/src/components/Sidebar.tsx", line: 42, note: "任务列表与筛选入口" },
      ],
    },
  });
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  const reads: Array<{ cwd: string; relativePath: string }> = [];
  const contents = [
    ...Array.from({ length: 41 }, (_, index) => `// 侧栏筛选说明 ${index + 1}`),
    "export const filterTasks = (items: string[]) => items;",
  ].join("\n");
  using _metadata = answerRpc(WS_METHODS.filesystemGetMetadata, ({ paths }: { paths: string[] }) =>
    Effect.succeed({ entries: paths.map(() => ({ kind: "file" as const })) }),
  );
  using _readFile = answerRpc(
    WS_METHODS.projectsReadFile,
    (input: { cwd: string; relativePath: string }) =>
      Effect.sync(() => {
        reads.push(input);
        return {
          relativePath: input.relativePath,
          contents,
          byteLength: new TextEncoder().encode(contents).length,
          truncated: false,
        };
      }),
  );
  const card = page.getByTestId("task-loop-plan-card");
  await card.getByRole("button", { name: "右侧细看" }).click();
  const panel = page.getByTestId("task-loop-plan-panel");
  await panel.getByRole("link", { name: /Sidebar\.tsx/ }).click();
  await vi.waitFor(() =>
    expect(
      reads.some((input) => input.relativePath.endsWith("apps/web/src/components/Sidebar.tsx")),
    ).toBe(true),
  );
  await vi.waitFor(() => {
    const line = document
      .querySelector("diffs-container")
      ?.shadowRoot?.querySelector('[data-line="42"]');
    expect(line?.textContent).toContain("export const filterTasks");
  });
});

it("keeps the plan panel open while refreshing an edited draft and its quick answer", async () => {
  const thread = chineseThread("task-loop-refresh", "跟进最新对话");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    holdRefreshedChallengeFeed: true,
    challengeResult: (_input, index) =>
      index === 0
        ? {}
        : {
            card: {
              ...taskCard,
              title: "更新后的筛选方案",
              goal: "## 新对话结论\n\n兼容最新需求。",
            },
            questions: [],
          },
  });
  await using _app = app;
  await openTaskLoopMenu();
  await page.getByRole("menuitem", { name: "整理方案", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card).toBeVisible();
  await typeDraft("补充最新需求：兼容旧线程。");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        text: "补充最新需求：兼容旧线程。",
      }),
    ),
  );
  await card.getByRole("button", { name: "右侧细看" }).click();
  const panel = page.getByTestId("task-loop-plan-panel");
  await expect.element(panel).toBeVisible();
  await panel.getByText("保留并组合已有筛选").click();
  const note = "保留上次选择，重启后也要恢复。";
  await userEvent.fill(panel.getByRole("textbox", { name: "一句话补充" }), note);
  await panel.getByRole("button", { name: "编辑", exact: true }).click();
  const edited = "## 调整后的方案\n\n保留尚未保存的筛选规则。";
  await userEvent.fill(panel.getByRole("textbox", { name: "任务详情" }), edited);
  await panel.getByRole("button", { name: "更多操作" }).click();
  await page.getByText("按最新对话更新", { exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(2));
  await vi.waitFor(() => expect(taskLoops.calls.challenge[1]?.runId).not.toBeNull());
  expect(taskLoops.calls.order).toEqual(["challenge", "cancel", "challenge"]);
  const first = taskLoops.calls.challenge[0]!;
  const second = taskLoops.calls.challenge[1]!;
  expect(taskLoops.calls.cancel[0]).toEqual({ runId: first.runId, expectedRevision: 2 });
  expect(second.input.requestId).not.toBe(first.input.requestId);
  expect(second.runId).not.toBe(first.runId);
  expect(second.runId).not.toBeNull();
  expect(second.input.sourceThreadId).toBe(thread.id);
  expect(second.input).not.toHaveProperty("throughMessageId");
  expect(second.input.draftText).toContain(edited);
  expect(second.input.draftText).toContain("需要保留已有筛选条件吗？");
  expect(second.input.draftText).toContain("保留并组合已有筛选");
  expect(second.input.draftText).toContain(note);
  expect(taskLoops.calls.launch).toHaveLength(0);
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await vi.waitFor(() =>
    expect(appAtomRegistry.get(serverEnvironment.taskLoopByThreadAtom(threadRef))?.phase).toBe(
      "cancelled",
    ),
  );
  await vi.waitFor(() => {
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(state.isOpen).toBe(true);
    expect(state.activeSurfaceId).toBe("task-plan");
    expect(state.surfaces.some((surface) => surface.kind === "task-plan")).toBe(true);
  });
  expect(taskLoops.runs().find((entry) => entry.id === first.runId)?.phase).toBe("cancelled");
  expect(taskLoops.runs().find((entry) => entry.id === second.runId)?.phase).toBe("challenging");
  taskLoops.releaseChallengeFeed();
  await expect.element(panel).toBeVisible();
  await expect.element(panel.getByText("更新后的筛选方案", { exact: true })).toBeVisible();
  expect(taskLoops.runs().find((entry) => entry.id === second.runId)?.phase).toBe("awaiting_card");
});

it("offers the three task actions in one menu and disables actions without input or changes", async () => {
  const thread = {
    ...chineseThread("task-loop-empty-existing", "先核对历史需求"),
    worktreePath: "/workspace/task-loop-no-changes",
  };
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    hasWorkingTreeChanges: false,
  });
  await using _app = app;
  const control = page.getByTestId("task-loop-control");
  const trigger = page.getByRole("button", { name: "任务流", exact: true });
  await expect.element(trigger).toBeEnabled();
  expect(control.element().contains(trigger.element())).toBe(true);
  expect(
    control.element().querySelectorAll("button").length +
      Number(control.element().matches("button")),
  ).toBe(1);
  expect(document.querySelectorAll('[data-testid="task-loop-control"]')).toHaveLength(1);
  const right = document.querySelector('[data-chat-composer-actions="right"]')!;
  expect(right.querySelector('[data-testid^="task-loop-"]')).toBeNull();
  expect(control.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    right.getBoundingClientRect().left,
  );
  await trigger.click();
  await expectWorkingTreeStatus(thread.worktreePath, false);
  const challenge = page.getByRole("menuitem", { name: "整理方案", exact: true });
  await expectMenuItemEnabled(challenge, true);
  await expectMenuItemEnabled(page.getByRole("menuitem", { name: "直接开工", exact: true }), false);
  await expectMenuItemEnabled(
    page.getByRole("menuitem", { name: "直接审查当前改动", exact: true }),
    false,
  );
  await expectSubmenuClosed(page.getByRole("menuitem", { name: "默认模型与规则", exact: true }));
  await expect.element(page.getByRole("combobox", { name: "开发搭档" })).not.toBeInTheDocument();
  const popup = challenge.element().closest('[data-slot="menu-popup"]');
  expect(popup).not.toBeNull();
  expect(popup!.textContent).not.toContain("·");
  await challenge.click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input.sourceThreadId).toBe(thread.id);
  expect(taskLoops.calls.launch).toHaveLength(0);
  expect(threadLaunches).toHaveLength(0);
});

it("disables planning as well when a new conversation has neither input nor changes", async () => {
  const thread = {
    ...chineseThread("task-loop-empty-new", "空对话", 0),
    worktreePath: "/workspace/task-loop-empty-new",
  };
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    hasWorkingTreeChanges: false,
  });
  await using _app = app;
  await openTaskLoopMenu();
  await expectWorkingTreeStatus(thread.worktreePath, false);
  for (const label of ["整理方案", "直接开工", "直接审查当前改动"]) {
    await expectMenuItemEnabled(page.getByRole("menuitem", { name: label, exact: true }), false);
  }
});

it("shows the same task actions and folded defaults in English", async () => {
  const thread = {
    ...chineseThread("task-loop-english", "English task loop"),
    worktreePath: "/workspace/task-loop-english",
  };
  const { app } = await mount({ path: `/${ENVIRONMENT_ID}/${thread.id}`, threads: [thread] });
  await using _app = app;
  await setLocale("en");
  await page.getByRole("button", { name: "Task loop", exact: true }).click();
  await expectMenuItemEnabled(page.getByRole("menuitem", { name: "Plan task", exact: true }), true);
  await expectMenuItemEnabled(
    page.getByRole("menuitem", { name: "Start work", exact: true }),
    false,
  );
  await expectMenuItemEnabled(
    page.getByRole("menuitem", { name: "Review current changes", exact: true }),
    true,
  );
  await expectSubmenuClosed(
    page.getByRole("menuitem", { name: "Default models and rules", exact: true }),
  );
  await expect.element(page.getByRole("combobox", { name: "Developer" })).not.toBeInTheDocument();
});

it("supports keyboard navigation through the actions and defaults submenu", async () => {
  const thread = {
    ...chineseThread("task-loop-keyboard", "键盘操作任务流"),
    worktreePath: "/workspace/task-loop-keyboard",
  };
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  await typeDraft("检查当前改动");
  const trigger = page.getByRole("button", { name: "任务流", exact: true });
  trigger.element().focus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: "整理方案", exact: true })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  await expect.element(page.getByRole("menuitem", { name: "直接开工", exact: true })).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const review = page.getByRole("menuitem", { name: "直接审查当前改动", exact: true });
  await expect.element(review).toHaveFocus();
  await userEvent.keyboard("{ArrowDown}");
  const defaults = page.getByRole("menuitem", { name: "默认模型与规则", exact: true });
  await expect.element(defaults).toHaveFocus();
  await userEvent.keyboard("{ArrowRight}");
  await expect.element(page.getByRole("combobox", { name: "开发搭档" })).toBeVisible();
  await vi.waitFor(() => expect(defaults.element().hasAttribute("data-popup-open")).toBe(true));
  expect(defaults.element().getAttribute("aria-haspopup")).toMatch(/^(menu|true)$/);
  await userEvent.keyboard("{Escape}");
  await expectSubmenuClosed(defaults);
  await expect.element(defaults).toHaveFocus();
  await userEvent.keyboard("{ArrowUp}{Enter}");
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({
    mode: "review_changes",
    sourceThreadId: thread.id,
    note: "检查当前改动",
  });
});

it("starts a working-tree review with the draft as a note and shows live progress", async () => {
  const thread = {
    ...chineseThread("task-loop-direct-review", "审查侧栏筛选的改动"),
    worktreePath: "/workspace/task-loop-direct-review",
  };
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    width: 1440,
    height: 900,
  });
  await using _app = app;
  await typeDraft("请重点检查旧筛选条件是否保留。");
  await openTaskLoopMenu();
  const review = page.getByRole("menuitem", { name: "直接审查当前改动", exact: true });
  for (const label of ["整理方案", "直接开工", "直接审查当前改动"]) {
    await expectMenuItemEnabled(page.getByRole("menuitem", { name: label, exact: true }), true);
  }
  await expectSubmenuClosed(page.getByRole("menuitem", { name: "默认模型与规则", exact: true }));
  const popup = review.element().closest('[data-slot="menu-popup"]');
  expect(popup).not.toBeNull();
  expect(popup!.textContent).not.toContain("·");
  await document.fonts.ready;
  await page.screenshot({
    path: "../../../../.t3/task-loop-ui/m2-review-entry/task-loop-menu-zh.png",
    animations: "disabled",
  });
  await review.click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({
    mode: "review_changes",
    sourceThreadId: thread.id,
    requestId: expect.any(String),
    note: "请重点检查旧筛选条件是否保留。",
  });
  expect(taskLoops.calls.launch[0]?.input).not.toHaveProperty("requirement");
  expect(taskLoops.calls.challenge).toHaveLength(0);
  expect(threadLaunches).toHaveLength(0);
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(0);
  await vi.waitFor(() =>
    expect(
      useComposerDraftStore.getState().getComposerDraft(scopeThreadRef(ENVIRONMENT_ID, thread.id))
        ?.prompt ?? "",
    ).toBe(""),
  );
  const started = taskLoops.runs()[0]!;
  expect(started).toMatchObject({ reviewOrigin: "working_tree", phase: "checking" });
  expect(started.card).not.toBeNull();
  await expect.element(page.getByTestId("task-loop-plan-card")).not.toBeInTheDocument();
  await act(() =>
    taskLoops.publish({
      ...started,
      revision: started.revision + 1,
      phase: "reviewing",
      statusReason: { code: "reviewing" },
      latestSnapshot: { ...candidate, round: 1 },
      localChecks: [reviewCheck({ round: 1 })],
      reviewerSelections: [carbon, opus],
    }),
  );
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  await vi.waitFor(() => expectExpandedProgress(progress.element()));
  await expect.element(progress.getByRole("status")).toHaveTextContent("正在交叉审查改动");
  for (const index of [0, 1]) {
    expect(progressStep(progress.element(), index).textContent).toContain("已跳过");
  }
  expect(progressStep(progress.element(), 2).getAttribute("data-state")).toBe("done");
  expect(progressStep(progress.element(), 2).textContent).toContain("本地检查通过");
  expect(progressStep(progress.element(), 3).getAttribute("data-state")).toBe("current");
  expect(progress.element().textContent).not.toContain("·");
  await document.fonts.ready;
  await page.screenshot({
    path: "../../../../.t3/task-loop-ui/m2-review-entry/direct-review-progress-zh.png",
    animations: "disabled",
  });
});

it("allows reviewing commits ahead of the base without uncommitted changes or a note", async () => {
  const thread = {
    ...chineseThread("task-loop-direct-review-branch", "审查分支上的提交"),
    worktreePath: "/workspace/task-loop-direct-review-branch",
  };
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    hasWorkingTreeChanges: false,
    aheadCount: 2,
  });
  await using _app = app;
  await openTaskLoopMenu();
  const review = page.getByRole("menuitem", { name: "直接审查当前改动", exact: true });
  await expectMenuItemEnabled(review, true);
  await review.click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({
    mode: "review_changes",
    sourceThreadId: thread.id,
    requestId: expect.any(String),
  });
  expect(taskLoops.calls.launch[0]?.input).not.toHaveProperty("note");
  expect(taskLoops.runs()[0]).toMatchObject({ reviewOrigin: "branch", phase: "checking" });
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  await vi.waitFor(() => expectExpandedProgress(progress.element()));
  for (const index of [0, 1]) {
    expect(progressStep(progress.element(), index).textContent).toContain("已跳过");
  }
  expect(progressStep(progress.element(), 2).getAttribute("data-state")).toBe("current");
});

it("keeps the review note if launching fails", async () => {
  const thread = {
    ...chineseThread("task-loop-review-failed", "审查启动失败"),
    worktreePath: "/workspace/task-loop-review-failed",
  };
  const { app } = await mount({ path: `/${ENVIRONMENT_ID}/${thread.id}`, threads: [thread] });
  await using _app = app;
  const pending = Promise.withResolvers<void>();
  const request = vi.fn(() =>
    Effect.promise(() => pending.promise).pipe(
      Effect.andThen(Effect.fail(new TaskLoopError({ code: "revision_conflict" }))),
    ),
  );
  using _failure = answerRpc(WS_METHODS.taskLoopLaunch, request);
  const note = "请特别检查筛选条件。";
  await typeDraft(note);
  await openTaskLoopMenu();
  await page.getByRole("menuitem", { name: "直接审查当前改动", exact: true }).click();
  await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
  const entry = page.getByRole("button", { name: "任务流", exact: true });
  await expect.element(entry).toBeDisabled();
  pending.resolve();
  await expect.element(entry).toBeEnabled();
  await expectTextContaining(page.getByTestId("composer-editor"), note);
});

it("opens presets for the current machine from the composer menu", async () => {
  const thread = {
    ...chineseThread("task-loop-presets", "任务筛选方案"),
    branch: "task/closed-loop",
  };
  const { app, router } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  await typeDraft("实现侧栏任务状态筛选，保留现有项目筛选和线程顺序。");
  await openTaskLoopSettings();
  await expectMenuItemEnabled(page.getByRole("menuitem", { name: "直接开工", exact: true }), true);
  const manage = page.getByRole("button", { name: "管理预设…" });
  await expect.element(manage).toBeVisible();
  const popup = manage.element().closest('[data-slot="menu-sub-content"]')!;
  await vi.waitFor(() => expect(getComputedStyle(popup).opacity).toBe("1"));
  await capture("composer-menu-zh");
  await manage.click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe("/settings/presets");
    expect(router.state.location.search).toMatchObject({ machine: ENVIRONMENT_ID });
  });
  await expect.element(page.getByRole("heading", { name: "模型预设" }).first()).toBeVisible();
});

it("sends an ordinary message from the send button without starting a task loop", async () => {
  const thread = chineseThread("task-loop-ordinary-send", "普通发送回归");
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  await typeDraft("先讨论验收细节");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toHaveLength(1),
  );
  expect(dispatchedCommands()).toContainEqual(
    expect.objectContaining({
      type: "message.dispatch",
      threadId: thread.id,
      text: "先讨论验收细节",
    }),
  );
  expect(taskLoops.calls.challenge).toHaveLength(0);
  expect(taskLoops.calls.launch).toHaveLength(0);
  expect(threadLaunches).toHaveLength(0);
});

it("passes popover recipe edits to a direct launch", async () => {
  const thread = chineseThread("task-loop-recipe", "配方微调");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  await typeDraft("实现项目筛选");
  await openTaskLoopSettings();
  await page.getByRole("combobox", { name: "审查搭档" }).click();
  await page.getByRole("option", { name: /@Review/ }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("combobox", { name: "审查模式" }).click();
  await page.getByRole("option", { name: "每轮先停" }).click();
  await page.getByRole("switch", { name: "独立分支" }).click();
  await page.getByRole("menuitem", { name: "直接开工", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({
    sourceThreadId: thread.id,
    requirement: "实现项目筛选",
    config: {
      developerPresetId: developerPreset.id,
      reviewerPresetId: developerPreset.id,
      reviewMode: "manual",
      useWorktree: true,
      deliveryTarget: "local_commit",
    },
  });
});

it.each(["challenging", "reviewing"] as const)(
  "shows parallel %s reviewers in the expanded progress",
  async (phase) => {
    const thread = chineseThread("task-loop-progress-" + phase, "交叉审查");
    const run = taskLoopRun(thread.id, {
      phase,
      statusReason: { code: phase === "challenging" ? "challenge_started" : "reviewing" },
      config: {
        ...taskLoopRun(thread.id).config,
        reviewerPresetId: carbonPreset.id,
        reviewerPresetIds: [carbonPreset.id, reviewerPreset.id],
      },
      card: null,
      questions: [],
      reviewerSelection: carbon,
      reviewerSelections: [carbon, opus],
    });
    const { app } = await mount({
      path: `/${ENVIRONMENT_ID}/${thread.id}`,
      threads: [thread],
      runs: [run],
    });
    await using _app = app;
    const progress = page.getByTestId("task-loop-progress");
    await expect
      .element(progress.getByRole("status"))
      .toHaveTextContent(phase === "challenging" ? "正在交叉检查方案" : "正在交叉审查改动");
    expectExpandedProgress(progress.element());
    expect(progress.element().textContent).toContain("Carbon");
    expect(progress.element().textContent).toContain("Review");
  },
);

function reviewButtons(step: Element) {
  return Array.from(step.querySelectorAll("button")).filter(
    (button) => button.textContent?.trim() === "查看过程",
  );
}

async function expectReadOnlyReviewPane(pane: ReturnType<typeof page.getByTestId>) {
  const bar = pane.element().querySelector<HTMLElement>('[data-chat-composer-overlay="true"]');
  expect(bar).not.toBeNull();
  expect(bar!.textContent).toContain("独立运行");
  expect(pane.element().querySelector('[contenteditable="true"]')).toBeNull();
  await vi.waitFor(() => expect(bar!.textContent).toContain("工作中"));
  await expect.element(page.elementLocator(bar!)).toBeVisible();
  await expect
    .element(pane.getByRole("button", { name: "停止子智能体", exact: true }))
    .toBeVisible();
}

function reportReviewThread(id: string, title: string) {
  const thread = chineseThread(id, title);
  const requests = [
    "请为项目增加周报预览和 Markdown 下载，并保留现有权限范围。",
    "请确认预览和下载的数据一致，也要支持窄屏。",
  ];
  const replies = [
    "我会先核对项目权限和导出接口，再整理实现方案。",
    "预览和下载会共用同一份数据，下载前再次检查权限。",
  ];
  return {
    ...thread,
    items: thread.items.map((item, index) =>
      item.type === "user_message"
        ? { ...item, text: requests[Math.floor(index / 2)]! }
        : item.type === "assistant_message"
          ? { ...item, text: replies[Math.floor(index / 2)]! }
          : item,
    ),
  };
}

it("streams both plan reviewers and opens their real threads beside the conversation", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-17T19:14:28.000Z"));
  const parent = reportReviewThread("plan-review-agents", "预览并导出项目周报");
  const astra = { instanceId: developerPreset.providerInstanceId, model: developerPreset.model };
  const carbonThread = {
    ...executionThread(
      "plan-carbon",
      "Carbon 方案评审",
      "正在检查方案的权限边界。",
      true,
      "独立评审方案。",
      carbon,
    ),
    systemReviewerOf: parent.id,
    activeRun: true as const,
  };
  const astraThread = {
    ...executionThread(
      "plan-astra",
      "Astra 方案评审",
      "正在核对预览与下载的一致性。",
      true,
      "独立评审方案。",
      astra,
    ),
    systemReviewerOf: parent.id,
    activeRun: true as const,
  };
  const source = parent;
  const run = taskLoopRun(source.id, {
    phase: "challenging",
    statusReason: { code: "challenge_started" },
    card: null,
    questions: [],
    config: {
      ...taskLoopRun(source.id).config,
      reviewerPresetId: carbonPreset.id,
      reviewerPresetIds: [carbonPreset.id, developerPreset.id],
    },
    reviewerSelection: carbon,
    reviewerSelections: [carbon, astra],
    reviewPanel: [],
  });
  const { app, router, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, carbonThread, astraThread],
    runs: [run],
    width: 1440,
    height: 900,
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress.getByRole("status")).toHaveTextContent("正在交叉检查方案");
  await act(() =>
    taskLoops.publish({
      ...run,
      revision: run.revision + 1,
      reviewPanel: [
        { stage: "challenge", selection: carbon, status: "running", threadId: carbonThread.id },
        { stage: "challenge", selection: astra, status: "running", threadId: astraThread.id },
      ],
    }),
  );
  await vi.waitFor(() => {
    const plan = progressStep(progress.element(), 0);
    for (const text of [
      "Carbon",
      "Astra",
      "正在检查方案的权限边界。",
      "正在核对预览与下载的一致性。",
    ])
      expect(plan.textContent).toContain(text);
    expect(reviewButtons(plan)).toHaveLength(2);
  });
  await vi.waitFor(() => {
    const sourceRef = scopeThreadRef(ENVIRONMENT_ID, source.id);
    expect(
      appAtomRegistry.get(environmentThreadDetails.threadOutlineAtom(sourceRef))?.projection
        .subagents,
    ).toEqual([]);
    expect(
      appAtomRegistry.get(environmentThreadDetails.threadAtom(sourceRef))?.projection.nodes,
    ).toEqual([]);
    for (const child of [carbonThread, astraThread]) {
      const childRef = scopeThreadRef(ENVIRONMENT_ID, child.id);
      const shell = appAtomRegistry.get(environmentThreadShells.threadShellAtom(childRef))?.source;
      expect(shell).toMatchObject({
        lineage: { parentThreadId: source.id, relationshipToParent: "subagent" },
        creationSource: "server",
        createdBy: "system",
        forkedFrom: null,
        runtimeMode: "approval-required",
        interactionMode: "default",
      });
      expect(shell).not.toHaveProperty("launchedFrom");
      expect(
        appAtomRegistry.get(environmentThreadDetails.threadOutlineAtom(childRef))?.projection.thread
          .launchedFrom,
      ).toEqual({ threadId: source.id });
    }
  });
  await act(() => updateExecutionActivity(carbonThread, "已确认权限边界，正在检查导出范围。"));
  await act(() => updateExecutionActivity(astraThread, "已核对预览数据，正在检查下载一致性。"));
  await vi.waitFor(() => {
    const plan = progressStep(progress.element(), 0);
    expect(plan.textContent).toContain("已确认权限边界，正在检查导出范围。");
    expect(plan.textContent).toContain("已核对预览数据，正在检查下载一致性。");
  });

  await userEvent.click(reviewButtons(progressStep(progress.element(), 0))[0]!);
  const pane = page.getByTestId("side-thread-pane");
  await expect.element(pane).toHaveAttribute("data-side-chat-pane", carbonThread.id);
  await expect.element(pane.getByText("已确认权限边界，正在检查导出范围。")).toBeVisible();
  await expectReadOnlyReviewPane(pane);
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${source.id}`);

  await pane.getByRole("button", { name: "在主视图中打开" }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${carbonThread.id}`),
  );
  await expect.element(page.getByText("已确认权限边界，正在检查导出范围。")).toBeVisible();
  const mainBar = document.querySelector<HTMLElement>('[data-chat-composer-overlay="true"]');
  expect(mainBar?.textContent).toContain("独立运行");
  expect(document.querySelector('[contenteditable="true"]')).toBeNull();
  await page.elementLocator(mainBar!).getByRole("button", { name: "打开父会话" }).click();
  await vi.waitFor(() =>
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${source.id}`),
  );
  await act(() =>
    updateExecutionActivity(
      astraThread,
      "已核对预览数据，正在检查下载一致性。",
      "activity-after-main-view",
    ),
  );
  await vi.waitFor(() =>
    expect(progressStep(progress.element(), 0).textContent).toContain(
      "已核对预览数据，正在检查下载一致性。",
    ),
  );
  await userEvent.click(reviewButtons(progressStep(progress.element(), 0))[0]!);
  await expect.element(pane).toHaveAttribute("data-side-chat-pane", carbonThread.id);

  await pane.getByRole("button", { name: "返回子智能体列表" }).click();
  const agents = page.getByTestId("thread-subagents-panel");
  await expect.element(agents.getByText(carbonThread.title)).toBeVisible();
  await expect.element(agents.getByText(astraThread.title)).toBeVisible();
  await vi.waitFor(() => {
    const sidebar = Array.from(document.querySelectorAll("[data-sidebar-row]"));
    expect(sidebar.some((row) => row.textContent?.includes(source.title))).toBe(true);
    for (const child of [carbonThread, astraThread])
      expect(sidebar.some((row) => row.textContent?.includes(child.title))).toBe(false);
  });

  await userEvent.click(reviewButtons(progressStep(progress.element(), 0))[1]!);
  await expect.element(pane).toHaveAttribute("data-side-chat-pane", astraThread.id);
  await expect.element(pane.getByText("已核对预览数据，正在检查下载一致性。")).toBeVisible();
  await expectReadOnlyReviewPane(pane);
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${source.id}`);

  await page.getByRole("button", { name: "切换会话详情面板" }).first().click();
  const lineage = await vi.waitFor(() => {
    const element = document.querySelector<HTMLElement>("[data-thread-relationships-panel]");
    expect(element).not.toBeNull();
    expect(element!.textContent).toContain(carbonThread.title);
    expect(element!.textContent).toContain(astraThread.title);
    return element!;
  });
  const carbonRow = page
    .elementLocator(lineage)
    .getByText(carbonThread.title)
    .element()
    .closest("li");
  expect(carbonRow?.textContent).toMatch(/2\s*(?:分|m)/);
  await page.elementLocator(lineage).getByText(carbonThread.title).hover();
  const stop = page.elementLocator(lineage).getByRole("button", {
    name: `停止子智能体 ${carbonThread.title}`,
  });
  await vi.waitFor(() => expect(stop.elements()).toHaveLength(1));
  await expect.element(stop).toBeVisible();
  await stop.click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.stop", threadId: carbonThread.id }),
    ),
  );
});

it.each(["command", "user_input"] as const)(
  "keeps a system child's %s request actionable in the side pane and main view",
  async (kind) => {
    const parent = reportReviewThread("requests-parent", "审查周报");
    const child = executionThread(
      "requests-child",
      "Carbon 方案评审",
      "等待确认",
      true,
      "独立评审方案。",
      carbon,
    );
    const requestId = RuntimeRequestId.make("pending-review");
    const nodeId = NodeId.make("review-request");
    const createdAt = child.runs[0]!.requestedAt;
    const first = child.items[0]!;
    if (first.type !== "user_message") throw new Error("Missing review instruction");
    const item = {
      ...first,
      nodeId,
      requestId,
      id: TurnItemId.make("review-request"),
      ordinal: child.items.length,
      status: "waiting" as const,
      completedAt: null,
    };
    const reviewer: FakeThread = {
      ...child,
      activeRun: true,
      systemReviewerOf: parent.id,
      pendingRuntimeRequest: { id: requestId, kind, createdAt },
      runtimeRequests: [
        {
          id: requestId,
          kind,
          nodeId,
          createdAt,
          status: "pending",
          providerTurnId: null,
          nativeRequestRef: null,
          resolvedAt: null,
          responseCapability: {
            type: "live",
            providerSessionId: ProviderSessionId.make("review-session"),
          },
        },
      ],
      items: [
        ...child.items,
        kind === "command"
          ? {
              ...item,
              type: "approval_request",
              requestKind: "command",
              prompt: "rg preview reports",
            }
          : {
              ...item,
              type: "user_input_request",
              questions: [
                {
                  id: "scope",
                  header: "审查范围",
                  question: "要检查哪些报告？",
                  options: [{ label: "本周报告", description: "仅本周" }],
                },
              ],
            },
      ],
    };
    const run = taskLoopRun(parent.id, {
      phase: "challenging",
      statusReason: { code: "challenge_started" },
      card: null,
      questions: [],
      reviewerSelection: carbon,
      reviewerSelections: [carbon],
      reviewPanel: [
        { stage: "challenge", selection: carbon, status: "running", threadId: child.id },
      ],
    });
    const { app, router } = await mount({
      path: `/${ENVIRONMENT_ID}/${parent.id}`,
      threads: [parent, reviewer],
      runs: [run],
    });
    await using _app = app;
    const progress = page.getByTestId("task-loop-progress");
    await expectTextContaining(progress, kind === "command" ? "待批准" : "需要输入");
    await userEvent.click(reviewButtons(progressStep(progress.element(), 0))[0]!);
    const pane = page.getByTestId("side-thread-pane");
    await expect.element(pane).toHaveAttribute("data-side-chat-pane", child.id);
    const approve = { name: "批准", exact: true } as const;
    const expectFixedReviewerControls = (question: Element) => {
      const form = question.closest('form[data-chat-composer-form="true"]');
      expect(form).not.toBeNull();
      const controls = form!.querySelectorAll<HTMLElement>(
        '[data-chat-provider-model-picker], [data-composer-shortcut~="composer.effort"], [data-composer-shortcut~="composer.mode"]',
      );
      expect(
        [...controls].filter(
          (control) =>
            !control.hasAttribute("disabled") &&
            control.getAttribute("aria-disabled") !== "true" &&
            !control.closest("[inert]"),
        ),
      ).toEqual([]);
    };
    const expectResponse = (index: 0 | 1) =>
      vi.waitFor(() =>
        expect(
          dispatchedCommands().filter((command) => command.type === "runtime-request.respond")[
            index
          ],
        ).toMatchObject({
          threadId: child.id,
          requestId,
          ...(kind === "command"
            ? { decision: index === 0 ? "accept" : "decline" }
            : { answers: { scope: "本周报告" } }),
        }),
      );
    if (kind === "command") {
      await expect.element(pane.getByTestId("composer-editor")).not.toBeInTheDocument();
      await expect.element(pane.getByText("独立运行")).toBeInTheDocument();
      await pane.getByRole("button", approve).click();
    } else {
      await expect.element(pane.getByText("要检查哪些报告？")).toBeVisible();
      expectFixedReviewerControls(pane.getByText("要检查哪些报告？").element());
      await pane.getByText("本周报告").click();
    }
    await expectResponse(0);
    // The fake environment keeps the request pending so we can also exercise the main view.
    await pane.getByRole("button", { name: "在主视图中打开" }).click();
    await vi.waitFor(() =>
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${child.id}`),
    );
    await expect
      .element(page.getByRole("button", { name: "任务流", exact: true }))
      .not.toBeInTheDocument();
    if (kind === "command") {
      await expect.element(page.getByTestId("composer-editor")).not.toBeInTheDocument();
      await expect.element(page.getByRole("button", approve)).toBeEnabled();
      await page.getByRole("button", { name: "拒绝", exact: true }).click();
    } else {
      await expect.element(page.getByText("要检查哪些报告？")).toBeVisible();
      expectFixedReviewerControls(page.getByText("要检查哪些报告？").element());
      await page.getByText("本周报告").click();
    }
    await expectResponse(1);
    expect(dispatchedCommands().some((command) => command.type === "message.dispatch")).toBe(false);
  },
);

it("shows live code-review activity and the skipped developer model without mobile overflow", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-17T19:14:28.000Z"));
  const parent = reportReviewThread("code-review-agents", "审查周报导出改动");
  const astra = { instanceId: developerPreset.providerInstanceId, model: developerPreset.model };
  const carbonThread = {
    ...executionThread(
      "review-carbon",
      "Carbon 代码审查",
      "正在检查导出时的项目权限。",
      true,
      "独立审查改动。",
      carbon,
    ),
    systemReviewerOf: parent.id,
    activeRun: true as const,
  };
  const source = parent;
  const run = taskLoopRun(source.id, {
    phase: "reviewing",
    statusReason: { code: "reviewing" },
    badge: { color: "blue", needsAttention: false, round: 2, maxRounds: 2 },
    latestSnapshot: candidate,
    localChecks: [reviewCheck()],
    card: { ...taskCard, title: "预览并导出项目周报" },
    config: {
      ...taskLoopRun(source.id).config,
      reviewerPresetId: carbonPreset.id,
      reviewerPresetIds: [carbonPreset.id, developerPreset.id],
    },
    reviewerSelection: carbon,
    reviewerSelections: [carbon, astra],
    reviewPanel: [
      { stage: "review", selection: carbon, status: "running", threadId: carbonThread.id },
      { stage: "review", selection: astra, status: "skipped", skipReason: "same_as_developer" },
    ],
  });
  const { app, router } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, carbonThread],
    runs: [run],
    width: 1440,
    height: 900,
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress.getByRole("status")).toHaveTextContent("正在交叉审查改动");
  await vi.waitFor(() => {
    const review = progressStep(progress.element(), 3);
    const checks = progressStep(progress.element(), 2);
    expect(checks.getAttribute("data-state")).toBe("done");
    expect(checks.textContent).toContain("本地检查通过");
    for (const text of ["Carbon", "Astra", "正在检查导出时的项目权限。", "与开发模型相同，已跳过"])
      expect(review.textContent).toContain(text);
    expect(reviewButtons(review)).toHaveLength(1);
  });
  await act(() => updateExecutionActivity(carbonThread, "正在核对下载前的权限校验。"));
  await vi.waitFor(() =>
    expect(progressStep(progress.element(), 3).textContent).toContain("正在核对下载前的权限校验。"),
  );
  await userEvent.click(reviewButtons(progressStep(progress.element(), 3))[0]!);
  const pane = page.getByTestId("side-thread-pane");
  await expect.element(pane).toHaveAttribute("data-side-chat-pane", carbonThread.id);
  await expect.element(pane.getByText("正在核对下载前的权限校验。")).toBeVisible();
  await expectReadOnlyReviewPane(pane);
  expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${source.id}`);

  await pane.getByRole("button", { name: "停止子智能体", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({ type: "thread.stop", threadId: carbonThread.id }),
    ),
  );

  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, source.id)));
  await page.viewport(390, 844);
  await vi.waitFor(() => {
    expectNoHorizontalOverflow();
    const review = progressStep(progress.element(), 3);
    expect(review.textContent).toContain("与开发模型相同，已跳过");
    expect(reviewButtons(review)).toHaveLength(1);
    expectWithinViewport(reviewButtons(review)[0]!);
  });
});

it("names the available reviewer when the first preset cannot start the challenge", async () => {
  const thread = chineseThread("task-loop-panel-preflight", "计划审查");
  const run = taskLoopRun(thread.id, {
    phase: "challenging",
    statusReason: { code: "challenge_started" },
    config: {
      ...taskLoopRun(thread.id).config,
      reviewerPresetIds: [reviewerPreset.id, carbonPreset.id],
    },
    card: null,
    questions: [],
    reviewerSelection: carbon,
    reviewerSelections: [carbon],
  });
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  await expect.element(page.getByRole("status").getByText("Carbon", { exact: true })).toBeVisible();
  await expect.element(page.getByTestId("task-loop-progress")).not.toBeInTheDocument();
});

it("keeps the ordered panel behind the plan gear and sends both reviewer fields", async () => {
  const thread = chineseThread("task-loop-panel", "调整交叉审查");
  const initial = taskLoopRun(thread.id);
  const run = {
    ...initial,
    questions: initial.questions.map((q) => ({ ...q, consensusCount: 2 })),
    reviewPanel: [
      { stage: "challenge", selection: opus, status: "succeeded" },
      { stage: "challenge", selection: carbon, status: "succeeded" },
      { stage: "challenge", selection: { ...opus, model: "offline-test" }, status: "failed" },
    ] as const,
  };
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card.getByText("2 位共识")).toBeVisible();
  await expect.element(card.getByText(/1 个审查模型未返回有效结果/)).toBeVisible();
  await card.getByText("查看详情").click();
  await expect.element(card.getByText("offline-test")).toBeVisible();
  await card.getByText("查看详情").click();
  const picker = page.getByRole("combobox", { name: "审查搭档" });
  await expect.element(picker).not.toBeInTheDocument();
  await card.getByRole("button", { name: "高级设置" }).click();
  await picker.click();
  await page.getByRole("option", { name: /@Carbon/ }).click();
  await userEvent.keyboard("{Escape}");
  expect(picker.element().textContent).toMatch(/@Review.*@Carbon/);
  expect(picker.element().textContent).not.toContain("·");
  await page.getByRole("button", { name: "上移 @Carbon" }).click();
  expect(picker.element().textContent).toMatch(/@Carbon.*@Review/);
  expect(picker.element().textContent).not.toContain("·");
  await userEvent.keyboard("{Escape}");
  await card.getByRole("radio", { name: /保留并组合已有筛选/ }).click();
  await card.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() =>
    expect(taskLoops.calls.update[0]?.config).toMatchObject({
      reviewerPresetId: carbonPreset.id,
      reviewerPresetIds: [carbonPreset.id, reviewerPreset.id],
    }),
  );
});

it("shows consensus and partial review failures without expanding review details", async () => {
  const { app } = await mountReview("review-panel", {
    reviewerSelections: [carbon, opus],
    reviewPanel: [
      { stage: "challenge", selection: opus, status: "failed" },
      { stage: "review", selection: carbon, status: "succeeded" },
      { stage: "review", selection: opus, status: "succeeded" },
      { stage: "review", selection: { ...opus, model: "offline-test" }, status: "timed_out" },
    ],
    findings: [reviewFinding({ reviewers: [carbon, opus] })],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review.getByText("2 位共识")).toBeVisible();
  await expect.element(review.getByText(/1 个审查模型未返回有效结果/)).toBeVisible();
  expectSlimReview(review.element());
  await review.getByText("查看详情").click();
  await expect.element(review.getByText("offline-test")).toBeVisible();
  await expect.element(review.getByText("已超时")).toBeVisible();
  await expect.element(review.getByText("carbon-test", { exact: true })).toBeVisible();
  expect(review.getByText("成功", { exact: true }).elements()).toHaveLength(2);
});

it("disables policy-locked recipe choices", async () => {
  const thread = chineseThread("task-loop-managed", "组织管理的任务");
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    managedPolicy: {
      organization: "测试组织",
      lockedSettings: ["taskLoopDefaults.reviewerPresetIds", "taskLoopDefaults.reviewMode"],
    },
  });
  await using _app = app;
  await openTaskLoopSettings();
  await expect.element(page.getByRole("combobox", { name: "开发搭档" })).toBeEnabled();
  await expect.element(page.getByRole("combobox", { name: "审查搭档" })).toBeDisabled();
  await expect.element(page.getByRole("combobox", { name: "审查模式" })).toBeDisabled();
  await expect.element(page.getByText("已由组织策略锁定")).toBeVisible();
});

it("disables independent branches for a non-Git workspace", async () => {
  const thread = {
    ...chineseThread("task-loop-non-git", "普通文件夹"),
    worktreePath: "/workspace/plain-folder",
  };
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    isGit: false,
  });
  await using _app = app;
  await openTaskLoopMenu();
  await expectMenuItemEnabled(
    page.getByRole("menuitem", { name: "直接审查当前改动", exact: true }),
    false,
  );
  await page.getByRole("menuitem", { name: "默认模型与规则", exact: true }).click();
  await expect.element(page.getByText("独立分支需要 Git 仓库。")).toBeVisible();
  await expect.element(page.getByRole("switch", { name: "独立分支" })).toBeDisabled();
});

it("does not update or launch until the required question has an answer", async () => {
  const thread = chineseThread("task-loop-unanswered", "需要确认的问题");
  const run = taskLoopRun(thread.id);
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card).toBeVisible();
  await card.getByTestId("task-loop-confirm").click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("请为每个问题选择一项或填写补充说明。");
  expect(taskLoops.calls.update).toHaveLength(0);
  expect(taskLoops.calls.launch).toHaveLength(0);
});

it("drafts a plan from the collapsed mobile composer without a new requirement", async () => {
  const thread = chineseThread("task-loop-mobile-launch", "移动端整理方案");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  await openTaskLoopMenu();
  await page.getByRole("menuitem", { name: "整理方案", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input.sourceThreadId).toBe(thread.id);
  expect(taskLoops.calls.launch).toHaveLength(0);
});

it("preserves a legacy scope when editing and launching a plan without questions", async () => {
  const thread = chineseThread("task-loop-no-questions", "无盲区的任务");
  const legacy = { ...taskCard, goal: "优化侧栏", scope: ["添加状态筛选", "保留线程原有排序"] };
  const run = taskLoopRun(thread.id, { questions: [], card: legacy });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  await expect.element(page.getByText("已核对代码库，未见关键盲区")).not.toBeInTheDocument();
  await expect.element(page.getByText("盲区快答")).not.toBeInTheDocument();
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card.getByText("保留线程原有排序", { exact: false })).toBeVisible();
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  await expect.element(card.getByRole("textbox", { name: "范围" })).not.toBeInTheDocument();
  await userEvent.fill(card.getByRole("textbox", { name: "任务详情" }), "优化侧栏筛选");
  await card.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.update[0]?.card).toMatchObject({
    goal: "优化侧栏筛选",
    scope: legacy.scope,
  });
  await card.getByRole("button", { name: "展开全文" }).click();
  for (const item of legacy.scope) {
    await vi.waitFor(() => expect(card.element().textContent).toContain(item));
  }
});

it.each(["thread", "draft"] as const)(
  "removes the task loop menu and shortcut from a captain %s",
  async (kind) => {
    const thread = {
      ...chineseThread("captain-source", "Captain"),
      captain: { promotedAt: "2026-11-01T00:00:00.000Z" },
    };
    const draft = { id: DraftId.make("draft-captain"), threadId: ThreadId.make("new-captain") };
    const { app, taskLoops, threadLaunches } = await mount({
      captainsEnabled: true,
      ...(kind === "draft"
        ? { path: `/draft/${draft.id}`, threads: [], draft }
        : { path: `/${ENVIRONMENT_ID}/${thread.id}`, threads: [thread] }),
    });
    await using _app = app;
    const control = page.getByTestId("task-loop-control");
    if (kind === "draft") {
      await expect.element(control).toBeVisible();
      await typeDraft("/captain");
      await page.getByText("/captain", { exact: true }).last().click();
      await vi.waitFor(() =>
        expect(useComposerDraftStore.getState().getDraftThread(draft.id)?.captain).toBe(true),
      );
    }
    await expect.element(control).not.toBeInTheDocument();
    await typeDraft("Check the release");
    await userEvent.keyboard("{Alt>}{Shift>}k{/Shift}{/Alt}");
    expect(taskLoops.calls.order).toEqual([]);
    expect(threadLaunches).toEqual([]);
  },
);

it("lists only the captain's own worker after a task loop review", async () => {
  const captain = {
    ...chineseThread("captain-with-history", "Captain"),
    captain: { promotedAt: "2026-11-01T00:00:00.000Z" },
  };
  const worker = {
    ...chineseThread("worker", "Delegated work"),
    delegatedTaskOf: captain.id,
  };
  const reviewer = {
    ...chineseThread("task-loop:old-reviewer", "Earlier review"),
    systemReviewerOf: captain.id,
  };
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${captain.id}`,
    threads: [captain, worker, reviewer],
    captainsEnabled: true,
  });
  await using _app = app;
  await setLocale("en");
  const toggle = page.getByRole("button", { name: "Toggle thread details panel" }).first();
  await expect.element(toggle).toBeVisible();
  if (toggle.element().getAttribute("aria-pressed") !== "true") await toggle.click();
  const panel = page.getByTestId("captain-threads");
  await expect.element(panel).toBeVisible();
  await expect.element(panel.getByText(worker.title)).toBeVisible();
  await expect.element(panel.getByRole("heading", { name: "1 thread" })).toBeVisible();
  await expect.element(panel.getByText(reviewer.title)).not.toBeInTheDocument();
});

it("keeps captain messages out of an old task loop awaiting guidance", async () => {
  const thread = {
    ...chineseThread("captain-legacy", "Captain"),
    captain: { promotedAt: "2026-11-01T00:00:00.000Z" },
  };
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    captainsEnabled: true,
    runs: [
      taskLoopRun(thread.id, {
        phase: "awaiting_decision",
        statusReason: { code: "manual_review" },
        latestSnapshot: candidate,
        findings: [reviewFinding()],
      }),
    ],
  });
  await using _app = app;
  await expect.element(page.getByTestId("task-loop-progress")).not.toBeInTheDocument();
  await typeDraft("Check the release");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        text: "Check the release",
      }),
    ),
  );
  expect(taskLoops.calls.order).toEqual([]);
});

it("hides /captain and both Make captain menus until the task loop ends", async () => {
  const thread = chineseThread("loop-promotion", "Loop source");
  const run = taskLoopRun(thread.id, {
    phase: "developing",
    statusReason: { code: "running" },
    questions: [],
  });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    captainsEnabled: true,
    runs: [run],
  });
  await using _app = app;
  await setLocale("en");
  const entry = page.getByText("Make captain", { exact: true });
  const slash = page.getByText("/captain", { exact: true });
  const checkMenus = async (available: boolean) => {
    const title = page.getByRole("button", { name: "Thread actions for Loop source" });
    const sidebarRow = Array.from(
      document.querySelectorAll<HTMLElement>("[data-sidebar-row]"),
    ).find((row) => row.textContent?.includes(thread.title));
    expect(sidebarRow).toBeDefined();
    const sidebar = page.elementLocator(sidebarRow!);
    for (const target of [title, sidebar]) {
      await target.click({ button: "right" });
      await expect.element(page.getByText(/Rename( thread|…)/).first()).toBeVisible();
      if (available) await expect.element(entry).toBeVisible();
      else await expect.element(entry).not.toBeInTheDocument();
      await userEvent.keyboard("{Escape}");
    }
    await typeDraft("/");
    await expect.element(page.getByRole("listbox", { name: "Commands" })).toBeVisible();
    if (available) await expect.element(slash).toBeVisible();
    else await expect.element(slash).not.toBeInTheDocument();
    await userEvent.keyboard("{Escape}{Backspace}");
  };
  await expect.element(page.getByTestId("task-loop-progress")).toBeVisible();
  await checkMenus(false);
  taskLoops.publish({
    ...run,
    revision: 2,
    phase: "cancelled",
    statusReason: { code: "user_cancelled" },
  });
  await expect.element(page.getByTestId("task-loop-control")).toBeVisible();
  await checkMenus(true);
});

it("hides task-loop entry points and sidebar filters when the capability is unavailable", async () => {
  const thread = chineseThread("task-loop-unavailable", "旧服务器对话");
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [taskLoopRun(thread.id)],
    taskLoopV1: false,
  });
  await using _app = app;
  await expect.element(page.getByTestId("task-loop-control")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-filters")).not.toBeInTheDocument();
});

it("keeps the conversation visible while controlling the execution checkout", async () => {
  const source = {
    ...chineseThread("task-loop-runway-source", "优化任务筛选"),
    worktreePath: "/workspace/source",
  };
  const instruction = "实现状态筛选并兼容原有项目筛选，只改 web/sidebar 目录。";
  const execution = {
    ...executionThread(
      "task-loop-runway-execution",
      "内部执行线程",
      "正在检查侧栏筛选条件。",
      true,
      instruction,
    ),
    worktreePath: "/workspace/execution",
  };
  const run = taskLoopRun(source.id, {
    phase: "developing",
    statusReason: { code: "running" },
    badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 2 },
    config: { ...taskLoopRun(source.id).config, useWorktree: true },
    branch: "task/sidebar-filters",
    executionThreadId: execution.id,
    throughMessageId: historyThrough(source.id, 2),
  });
  const { app, router, taskLoops, diff } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, execution],
    runs: [run],
    width: 1440,
    height: 900,
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  expectExpandedProgress(progress.element());
  await expectTextContaining(progress, "正在检查侧栏筛选条件。");
  await act(() =>
    updateExecutionActivity(
      execution,
      "正在实现状态筛选并保留项目条件。 API_KEY=unsafe-placeholder",
    ),
  );
  await expectTextContaining(progress, "正在实现状态筛选并保留项目条件。");
  await expectTextContaining(progress, "API_KEY", false);
  await expectTextContaining(progress, "unsafe-placeholder", false);
  await expectTextContaining(progress, instruction, false);
  await act(() =>
    updateExecutionActivity(execution, "已组合状态和项目筛选，正在检查旧线程。", "activity-next"),
  );
  await expectTextContaining(progress, "已组合状态和项目筛选，正在检查旧线程。");
  const toggle = progressToggle(progress.element());
  await userEvent.click(toggle);
  expectCollapsedProgress(progress.element());
  await userEvent.click(toggle);
  expectExpandedProgress(progress.element());
  const view = progress.getByRole("button", { name: "查看过程", exact: true });
  await expect.element(view).toBeVisible();
  expect(view.element().querySelector("svg")).not.toBeNull();
  await view.click();
  const sourceRef = scopeThreadRef(ENVIRONMENT_ID, source.id);
  await vi.waitFor(() => {
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, sourceRef);
    expect(state.isOpen).toBe(true);
    expect(state.activeSurfaceId).toBe(`thread:${execution.id}`);
    expect(state.surfaces).toContainEqual({
      id: `thread:${execution.id}`,
      kind: "thread",
      threadId: execution.id,
    });
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${source.id}`);
  });
  const pane = page.getByTestId("side-thread-pane");
  await expect.element(pane).toHaveAttribute("data-side-chat-pane", execution.id);
  await expect.element(pane.getByText("已组合状态和项目筛选，正在检查旧线程。")).toBeVisible();
  for (const action of ["查看差异", "停止"]) {
    await expect.element(progress.getByRole("button", { name: action, exact: true })).toBeVisible();
  }
  await expect.element(page.getByTestId("task-loop-runway")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-history")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-filters")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-review")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-control")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: "查看执行" })).not.toBeInTheDocument();
  for (const text of [...conversationQuestions, ...conversationAnswers]) {
    await expect.element(page.getByText(text).first()).toBeVisible();
  }
  const positions = [
    conversationQuestions[0]!,
    conversationAnswers[0]!,
    conversationQuestions[1]!,
    conversationAnswers[1]!,
  ].map((text) => page.getByText(text).first().element().getBoundingClientRect().top);
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card).toBeVisible();
  await expect.element(card.getByTestId("task-loop-markdown")).not.toBeInTheDocument();
  expectNoHorizontalOverflow();
  await act(() => useRightPanelStore.getState().close(sourceRef));
  await captureSlim("running-quiet-zh");

  await progress.getByRole("button", { name: "查看差异" }).click();
  await vi.waitFor(() =>
    expect(diff.previews.some((input) => input.cwd === "/workspace/execution")).toBe(true),
  );
  await expect.element(page.getByText("execution-only.ts", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "展开 src/execution-only.ts" }).click();
  await expect
    .element(page.getByText("showTaskLoop(filter);", { exact: false }).first())
    .toBeVisible();
  await card.getByRole("button", { name: "展开全文" }).click();
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "筛选规则");
  await progress.getByRole("button", { name: "停止", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.pause).toHaveLength(1));
  await expect.element(progress.getByRole("button", { name: "继续" })).toBeVisible();
  await expect.element(progress.getByRole("button", { name: "取消" })).toBeVisible();
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  await typeDraft("继续讨论验收标准");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(
      dispatchedCommands().some(
        (command) =>
          command.type === "message.dispatch" &&
          command.threadId === source.id &&
          command.text === "继续讨论验收标准",
      ),
    ).toBe(true),
  );
});

it("does not offer review-mode changes while delivery is in progress", async () => {
  const source = chineseThread("task-loop-delivering", "交付任务");
  const run = taskLoopRun(source.id, {
    phase: "delivering",
    statusReason: { code: "delivering" },
    executionThreadId: ThreadId.make("thread:task-loop-delivering-execution"),
  });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source],
    runs: [run],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  await expect.element(page.getByTestId("task-loop-mode")).not.toBeInTheDocument();
  expectExpandedProgress(progress.element());
  expect(taskLoops.calls.mode).toHaveLength(0);
  expect(taskLoops.calls.pause).toHaveLength(0);
});

it("rechecks an unconfigured candidate instead of silently delivering it", async () => {
  const { app, run, taskLoops } = await mountReview("review-checks-unconfigured", {
    statusReason: { code: "checks_unconfigured" },
    localChecks: [],
    findings: [],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  await review.getByRole("button", { name: "重新检查" }).click();
  await vi.waitFor(() =>
    expect(taskLoops.calls.resume).toEqual([{ runId: run.id, expectedRevision: run.revision }]),
  );
  await expectRunPhase(taskLoops, run, "checking");
  expect(taskLoops.calls.resolve).toHaveLength(0);
});

it("shows the incomplete snapshot reason and rechecks it through resume", async () => {
  const reason = "无法读取 src/sidebar.ts，候选快照不完整。";
  const { app, run, taskLoops } = await mountReview("review-snapshot-incomplete", {
    statusReason: { code: "snapshot_incomplete" },
    latestSnapshot: { ...candidate, truncated: true, incompleteReason: reason },
    localChecks: [],
    findings: [],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review.getByText(reason)).toBeVisible();
  await review.getByRole("button", { name: "重新检查" }).click();
  await vi.waitFor(() =>
    expect(taskLoops.calls.resume).toEqual([{ runId: run.id, expectedRevision: run.revision }]),
  );
  expect(taskLoops.calls.resolve).toHaveLength(0);
  await expectRunPhase(taskLoops, run, "checking");
});

it("reveals a protected test in the diff even when test files are hidden, then restores it", async () => {
  const { app, source, run, taskLoops } = await mountReview("review-test-protection", {
    statusReason: { code: "test_protected" },
    protectionViolations: [testProtection],
    localChecks: [],
    findings: [],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  await expect.element(review.getByText(testProtection.summary)).toBeVisible();
  expectSlimReview(review.element());
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, source.id);
  await act(() => useRightPanelStore.getState().open(threadRef, "diff"));
  const hide = page.getByRole("button", { name: "隐藏测试文件" });
  await hide.click();
  await expect.element(hide).toHaveAttribute("aria-pressed", "true");
  expect(localStorage.getItem("t3code.diffHideTestFiles")).toBe("true");
  for (const verb of ["展开", "折叠"]) {
    await expect
      .element(page.getByRole("button", { name: `${verb} ${protectedPath}` }))
      .not.toBeInTheDocument();
  }
  await review.getByText(`${protectedPath}:1`, { exact: false }).click();
  await expectFocusedDiffLine(1, "new");
  await expect.element(hide).toHaveAttribute("aria-pressed", "true");
  expect(localStorage.getItem("t3code.diffHideTestFiles")).toBe("true");
  await expect
    .element(page.getByRole("button", { name: `折叠 ${protectedPath}` }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(page.getByText("test.skip('组合筛选'", { exact: false })).toBeVisible();
  await captureSlim("test-protection-slim-zh");
  await review.getByRole("button", { name: "还原老测试继续改" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toEqual({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "revert_tests_and_fix",
  });
  await expectRunPhase(taskLoops, run, "developing");
});

it("can allow protected test changes or pause without making a decision", async () => {
  const { app, run, taskLoops } = await mountReview("review-allow-tests", {
    statusReason: { code: "test_protected" },
    protectionViolations: [testProtection],
    localChecks: [],
    findings: [],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  expectSlimReview(review.element());
  await review.getByRole("button", { name: "允许这样改" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toEqual({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "allow_test_changes",
  });
  await expectRunPhase(taskLoops, run, "checking");
  const retried = { ...run, revision: run.revision + 2 };
  taskLoops.publish(retried);
  await expect.element(review.getByRole("button", { name: "先暂停" })).toBeVisible();
  await review.getByRole("button", { name: "先暂停" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.pause).toHaveLength(1));
  expect(taskLoops.calls.pause[0]).toEqual({ runId: run.id, expectedRevision: retried.revision });
  await expectRunPhase(taskLoops, retried, "paused");
});

it("only permits pausing when a test-protection decision has no listed violations", async () => {
  const { app, run, taskLoops } = await mountReview("review-empty-test-protection", {
    statusReason: { code: "test_protected" },
    protectionViolations: [],
    localChecks: [],
    findings: [],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review.getByRole("button", { name: "还原老测试继续改" })).toBeDisabled();
  await expect.element(review.getByRole("button", { name: "允许这样改" })).toBeDisabled();
  await review.getByRole("button", { name: "先暂停" }).click();
  await vi.waitFor(() =>
    expect(taskLoops.calls.pause).toEqual([{ runId: run.id, expectedRevision: run.revision }]),
  );
  expect(taskLoops.calls.resolve).toHaveLength(0);
  await expectRunPhase(taskLoops, run, "paused");
});

it("does not offer an unavailable revert for a protected test", async () => {
  const { app, run, taskLoops } = await mountReview("review-non-revertible", {
    statusReason: { code: "test_protected" },
    protectionViolations: [{ ...testProtection, revertible: false }],
    localChecks: [],
    findings: [],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review.getByRole("button", { name: "还原老测试继续改" })).toBeDisabled();
  await review.getByRole("button", { name: "先暂停" }).click();
  await vi.waitFor(() =>
    expect(taskLoops.calls.pause).toEqual([{ runId: run.id, expectedRevision: run.revision }]),
  );
  expect(taskLoops.calls.resolve).toHaveLength(0);
});

it("requires A/B before sending guidance and reveals both sides of the diff", async () => {
  const { app, run, taskLoops } = await mountReview("review-findings", {
    statusReason: { code: "review_decision" },
    localChecks: [
      reviewCheck({
        id: "old-check",
        name: "上一轮检查",
        snapshotId: "candidate-1",
        round: 1,
        passed: false,
        exitCode: 1,
        outputTail: "上一轮失败日志 token=[redacted]",
      }),
      reviewCheck({ outputTail: "当前检查通过 token=[redacted]" }),
    ],
    findings: [
      reviewFinding({
        id: "old-finding",
        title: "上一轮的问题",
        snapshotId: "candidate-1",
        round: 1,
        disposition: "resolved",
        resolvedInRound: 2,
      }),
      ...reviewFindings,
    ],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  expectSlimReview(review.element());
  await expect.element(review.getByText("如何处理旧筛选条件？")).toBeVisible();
  await expect.element(review.getByText("下一轮将一并修复：")).toBeVisible();
  expect(review.element().querySelectorAll("ol > li")).toHaveLength(1);
  expect(review.element().querySelectorAll("ul > li")).toHaveLength(2);
  for (const text of ["上一轮的问题", "空列表提示可以更清楚"]) {
    expect(
      review
        .getByText(text)
        .elements()
        .filter((element) => element.getClientRects().length),
    ).toHaveLength(0);
  }
  await expect.element(page.getByTestId("task-loop-control")).not.toBeInTheDocument();
  const composer = page.getByTestId("composer-editor");
  await expect.element(page.getByText("输入补充说明，发送后按所选继续修复…")).toBeVisible();
  const guidance = "保留项目筛选，并修复影响旧线程的问题。";
  await typeDraft(guidance);
  await userEvent.keyboard("{Enter}");
  await expect.element(page.getByText("请先在上方选择方案 A 或 B。")).toBeVisible();
  await expectTextContaining(composer, guidance);
  expect(taskLoops.calls.resolve).toHaveLength(0);
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(0);

  await review.getByRole("radio", { name: /组合项目筛选与状态筛选/ }).click();
  await expect.element(page.getByText("请先在上方选择方案 A 或 B。")).not.toBeInTheDocument();
  const oldFinding = review.getByText("项目筛选被状态筛选覆盖").element().closest("article");
  expect(oldFinding).not.toBeNull();
  await page.elementLocator(oldFinding!).getByText(`${reviewPath}:2`, { exact: false }).click();
  await expectFocusedDiffLine(2, "old");
  const choice = review.getByText("如何处理旧筛选条件？").element().closest("article");
  expect(choice).not.toBeNull();
  await page.elementLocator(choice!).getByText(`${reviewPath}:2`, { exact: false }).click();
  await expectFocusedDiffLine(2, "new");
  await clearComposer();
  await expect.element(page.getByText("输入补充说明，发送后按所选继续修复…")).toBeVisible();
  await captureSlim("decision-composer-zh");
  await review.getByText("查看详情", { exact: true }).click();
  await expectTextContaining(review, "当前检查通过 token=[redacted]");
  await expectTextContaining(review, "上一轮失败日志 token=[redacted]");
  await expect.element(review.getByText("空列表提示可以更清楚")).toBeVisible();
  await expect.element(review.getByText("上一轮的问题")).toBeVisible();
  expect(review.element().textContent).not.toContain("·");
  await review.getByText("查看详情", { exact: true }).click();
  await expect.element(review.getByText("上一轮的问题")).not.toBeInTheDocument();
  await typeDraft(guidance);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toEqual({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "review_response",
    snapshotId: candidate.id,
    action: "fix_selected",
    dispositions: [
      { findingId: "finding-decision", disposition: "choose_a" },
      { findingId: "finding-defect", disposition: "fix" },
      { findingId: "finding-drift", disposition: "fix" },
    ],
    userGuidance: guidance,
  });
  await expectRunPhase(taskLoops, run, "developing");
  await expectTextContaining(composer, guidance, false);
});

it.each(["review_decision", "manual_review", "circuit_breaker"] as const)(
  "offers a single decision as an immediate A/B shortcut at %s",
  async (code) => {
    const { app, run, taskLoops } = await mountReview(`review-single-decision-${code}`, {
      statusReason: { code },
      findings: [reviewFindings[0]!],
    });
    await using _app = app;
    const review = page.getByTestId("task-loop-review");
    await expect.element(review).toBeVisible();
    expectSlimReview(review.element());
    await review.getByRole("button", { name: "按方案 B 继续" }).click();
    await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
    expect(taskLoops.calls.resolve[0]).toMatchObject({
      runId: run.id,
      expectedRevision: run.revision,
      kind: "review_response",
      snapshotId: candidate.id,
      action: "fix_selected",
      dispositions: [{ findingId: "finding-decision", disposition: "choose_b" }],
    });
    await expectRunPhase(taskLoops, run, "developing");
  },
);

it("shows low-priority feedback inline when it is the only suggestion in manual review", async () => {
  const id = "review-only-low";
  const { app } = await mountReview(id, {
    config: { ...taskLoopRun(ThreadId.make(id)).config, reviewMode: "manual" },
    findings: [reviewFindings[3]!],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review.getByText("空列表提示可以更清楚")).toBeVisible();
  expectSlimReview(review.element());
  await review.getByText("查看详情", { exact: true }).click();
  await expect.element(review.getByText("全部检查通过")).toBeVisible();
  expect(review.getByText("空列表提示可以更清楚").elements()).toHaveLength(1);
});

it.each(["unavailable", "running", "compaction"] as const)(
  "submits review guidance independently of the source chat (%s)",
  async (state) => {
    const id = `review-guidance-${state}`;
    const history =
      state === "compaction" ? coldClaudeThread(id) : chineseThread(id, "审查指导", 1);
    const source =
      state === "running"
        ? {
            ...history,
            runs: [{ ...history.runs[0]!, status: "running" as const, completedAt: null }],
          }
        : history;
    const { app, taskLoops } = await mount({
      path: `/${ENVIRONMENT_ID}/${source.id}`,
      threads: [source],
      ...(state === "unavailable" ? { providers: [] } : {}),
      ...(state === "compaction" ? { width: 390, height: 844, requireComposerVisible: false } : {}),
    });
    await using _app = app;
    if (state === "compaction") await page.getByRole("button", { name: "展开输入框" }).click();
    if (state === "unavailable") {
      await expect.element(page.getByText("请在设置中启用一个提供方后再发送消息")).toBeVisible();
    } else {
      await expect
        .element(
          page.getByRole("button", {
            name: state === "running" ? "停止生成" : "压缩后发送",
            exact: true,
          }),
        )
        .toBeVisible();
    }
    const run = taskLoopRun(source.id, {
      phase: "awaiting_decision",
      statusReason: { code: "manual_review" },
      badge: { color: "amber", needsAttention: true, round: 2, maxRounds: 2 },
      latestSnapshot: candidate,
      findings: [reviewFinding()],
      questions: [],
    });
    taskLoops.publish(run);
    await expect.element(page.getByText("输入补充说明，发送后按建议继续修复…")).toBeVisible();
    const guidance = "请保留项目筛选。";
    await typeDraft(guidance);
    const send = page.getByRole("button", { name: "发送消息", exact: true });
    await expect.element(send).toBeEnabled();
    expect(document.querySelector("[data-chat-composer-compact-send]")).toBeNull();
    if (state === "compaction") {
      await page.getByTestId("task-loop-review").getByText("项目筛选被状态筛选覆盖").click();
      await expect.element(page.getByRole("button", { name: "展开输入框" })).toBeVisible();
    }
    await send.click();
    await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
    expect(taskLoops.calls.resolve[0]).toMatchObject({
      runId: run.id,
      kind: "review_response",
      action: "fix_selected",
      userGuidance: guidance,
      dispositions: [{ findingId: "finding-defect", disposition: "fix" }],
    });
    await expectRunPhase(taskLoops, run, "developing");
    expect(
      dispatchedCommands().filter((command) => command.type === "message.dispatch"),
    ).toHaveLength(0);
  },
);

it("sends circuit-breaker guidance from the native composer even after a failed check", async () => {
  const { app, run, taskLoops } = await mountReview("review-circuit-breaker", {
    statusReason: { code: "circuit_breaker" },
    localChecks: [
      reviewCheck({
        id: "failed-check",
        exitCode: 1,
        passed: false,
        outputTail: "筛选测试失败：项目条件丢失 token=[redacted]",
      }),
    ],
    findings: [reviewFinding()],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  await expect.element(page.getByTestId("task-loop-progress")).toBeVisible();
  expectCollapsedProgress(page.getByTestId("task-loop-progress").element());
  expectSlimReview(review.element());
  await expect
    .element(review.getByRole("button", { name: "忽略剩余并交付" }))
    .not.toBeInTheDocument();
  await expect.element(review.getByRole("button", { name: "停下我来改" })).toBeVisible();
  await expect.element(page.getByText("输入一句指导，发送后再改 1 轮…")).toBeVisible();
  await review.getByText("查看详情", { exact: true }).click();
  await expectTextContaining(review, "筛选测试失败：项目条件丢失 token=[redacted]");
  await review.getByText("查看详情", { exact: true }).click();
  await typeDraft("保留项目筛选，并先修复失败的测试。");
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toEqual({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "review_response",
    snapshotId: candidate.id,
    action: "fix_selected",
    dispositions: [{ findingId: "finding-defect", disposition: "fix" }],
    userGuidance: "保留项目筛选，并先修复失败的测试。",
  });
  await expectRunPhase(taskLoops, run, "developing");
});

it("blocks repeat submissions and preserves guidance when the review decision is rejected", async () => {
  const { app } = await mountReview("review-rejected-guidance", {
    statusReason: { code: "manual_review" },
    findings: [reviewFinding()],
  });
  await using _app = app;
  const requests: TaskLoopResolveDecisionInput[] = [];
  const pending = Promise.withResolvers<void>();
  using _failure = answerRpc(
    WS_METHODS.taskLoopResolveDecision,
    (input: TaskLoopResolveDecisionInput) => {
      requests.push(input);
      return Effect.promise(() => pending.promise).pipe(
        Effect.andThen(Effect.fail(new TaskLoopError({ code: "revision_conflict" }))),
      );
    },
  );
  const guidance = "请保留原有项目筛选。";
  await typeDraft(guidance);
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => expect(requests).toHaveLength(1));
  await expect.element(page.getByRole("button", { name: "正在发送消息" })).toBeDisabled();
  await userEvent.keyboard("{Enter}");
  pending.resolve();
  await expect.element(page.getByRole("button", { name: "发送消息", exact: true })).toBeEnabled();
  expect(requests).toHaveLength(1);
  await expectTextContaining(page.getByTestId("composer-editor"), guidance);
  await expect.element(page.getByTestId("task-loop-review")).toBeVisible();
});

it("stops a circuit-breaker review without guidance and permits normal chat", async () => {
  const { app, source, run, taskLoops } = await mountReview("review-stop-circuit", {
    statusReason: { code: "circuit_breaker" },
    localChecks: [reviewCheck({ passed: false, exitCode: 1 })],
    findings: [reviewFinding()],
  });
  await using _app = app;
  await page.getByTestId("task-loop-review").getByRole("button", { name: "停下我来改" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toEqual({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "review_response",
    snapshotId: candidate.id,
    action: "stop_here",
    dispositions: [],
  });
  await expectRunPhase(taskLoops, run, "paused");
  await typeDraft("我会自己处理这个问题。");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: source.id,
        text: "我会自己处理这个问题。",
      }),
    ),
  );
});

it("delivers passed circuit-breaker checks with an automatic ignore note", async () => {
  const { app, run, taskLoops } = await mountReview("review-deliver-circuit", {
    statusReason: { code: "circuit_breaker" },
    findings: [reviewFinding()],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  expectSlimReview(review.element());
  await review.getByRole("button", { name: "忽略剩余并交付" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toMatchObject({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "review_response",
    snapshotId: candidate.id,
    action: "proceed_delivery",
    dispositions: [
      { findingId: "finding-defect", disposition: "ignore", note: expect.stringMatching(/\S/) },
    ],
  });
  await expectRunPhase(taskLoops, run, "delivering");
});

it.each([
  {
    label: "按建议修复",
    action: "fix_selected" as const,
    disposition: "fix" as const,
    phase: "developing" as const,
  },
  {
    label: "忽略并交付",
    action: "proceed_delivery" as const,
    disposition: "ignore" as const,
    phase: "delivering" as const,
  },
  {
    label: "停下我来改",
    action: "stop_here" as const,
    disposition: null,
    phase: "paused" as const,
  },
])("routes manual-review action $action", async ({ label, action, disposition, phase }) => {
  const { app, run, taskLoops } = await mountReview(`review-manual-${action}`, {
    statusReason: { code: "manual_review" },
    findings: [reviewFinding()],
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  expectSlimReview(review.element());
  await review.getByRole("button", { name: label }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toMatchObject({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "review_response",
    snapshotId: candidate.id,
    action,
    dispositions:
      disposition === "ignore"
        ? [{ findingId: "finding-defect", disposition, note: expect.stringMatching(/\S/) }]
        : disposition === "fix"
          ? [{ findingId: "finding-defect", disposition }]
          : [],
  });
  await expectRunPhase(taskLoops, run, phase);
});

it.each([
  { code: "ready_to_commit" as const, existingCommit: false },
  { code: "push_failed" as const, existingCommit: true },
])("allows local delivery from $code", async ({ code, existingCommit }) => {
  const config = {
    ...taskLoopRun(ThreadId.make("delivery-config")).config,
    deliveryTarget: "gitee_push" as const,
  };
  const { app, run, taskLoops } = await mountReview(`review-${code}`, {
    statusReason: { code },
    config,
    findings: [],
    ...(existingCommit
      ? {
          deliveryReceipt: {
            target: "gitee_push" as const,
            snapshotId: candidate.id,
            commitSha: "e".repeat(40),
            treeOid: candidate.treeOid,
            branch: "task/sidebar-filters",
            pushedRemote: null,
            prSummaryMarkdown: null,
            completedAt: "2026-11-01T00:00:00.000Z",
          },
        }
      : {}),
  });
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await review
    .getByRole("button", { name: existingCommit ? "保留本地提交并完成" : "确认本地提交" })
    .click();
  await vi.waitFor(() => expect(taskLoops.calls.resolve).toHaveLength(1));
  expect(taskLoops.calls.resolve[0]).toEqual({
    runId: run.id,
    expectedRevision: run.revision,
    kind: "confirm_delivery",
    action: "commit_now",
  });
  await expectRunPhase(taskLoops, run, existingCommit ? "completed" : "delivering");
});

it.each([
  { code: "ready_to_commit" as const, label: "提交并推送 Gitee", existingCommit: false },
  { code: "push_failed" as const, label: "重试推送 Gitee", existingCommit: true },
])("confirms or retries a Gitee push from $code", async ({ code, label, existingCommit }) => {
  const config = {
    ...taskLoopRun(ThreadId.make("push-config")).config,
    deliveryTarget: "gitee_push" as const,
  };
  const { app, run, taskLoops } = await mountReview(`review-push-${code}`, {
    statusReason: { code },
    config,
    findings: [],
    ...(existingCommit
      ? {
          deliveryReceipt: {
            target: "gitee_push" as const,
            snapshotId: candidate.id,
            commitSha: "e".repeat(40),
            treeOid: candidate.treeOid,
            branch: "task/sidebar-filters",
            pushedRemote: null,
            prSummaryMarkdown: null,
            completedAt: "2026-11-01T00:00:00.000Z",
          },
        }
      : {}),
  });
  await using _app = app;
  await page.getByTestId("task-loop-review").getByRole("button", { name: label }).click();
  await vi.waitFor(() =>
    expect(taskLoops.calls.resolve).toEqual([
      {
        runId: run.id,
        expectedRevision: run.revision,
        kind: "confirm_delivery",
        action: "commit_and_push",
      },
    ]),
  );
  await expectRunPhase(taskLoops, run, "delivering");
});

it.each([
  { label: "确认本地提交", action: "commit_now" as const, phase: "delivering" as const },
  { label: "先停下，不提交", action: "stop_here" as const, phase: "paused" as const },
])(
  "offers only local commit or stopping when Gitee is unavailable: $action",
  async ({ label, action, phase }) => {
    const config = {
      ...taskLoopRun(ThreadId.make("unavailable-config")).config,
      deliveryTarget: "gitee_push" as const,
    };
    const { app, run, taskLoops } = await mountReview(`review-unavailable-${action}`, {
      statusReason: { code: "gitee_remote_unavailable" },
      config,
      findings: [],
    });
    await using _app = app;
    const review = page.getByTestId("task-loop-review");
    await expect.element(review.getByRole("button", { name: "确认本地提交" })).toBeVisible();
    await expect.element(review.getByRole("button", { name: "先停下，不提交" })).toBeVisible();
    await expect
      .element(review.getByRole("button", { name: "提交并推送 Gitee" }))
      .not.toBeInTheDocument();
    await expect
      .element(review.getByRole("button", { name: "重试推送 Gitee" }))
      .not.toBeInTheDocument();
    await review.getByRole("button", { name: label }).click();
    await vi.waitFor(() =>
      expect(taskLoops.calls.resolve).toEqual([
        {
          runId: run.id,
          expectedRevision: run.revision,
          kind: "confirm_delivery",
          action,
        },
      ]),
    );
    await expectRunPhase(taskLoops, run, phase);
  },
);

it("keeps the review card and native composer usable at 390 pixels", async () => {
  const { app, source } = await mountReview(
    "review-mobile",
    { statusReason: { code: "review_decision" }, findings: reviewFindings.slice(0, 2) },
    { width: 390, height: 844 },
  );
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  await expect.element(page.getByTestId("task-loop-progress")).toBeVisible();
  expectCollapsedProgress(page.getByTestId("task-loop-progress").element());
  await expectTextContaining(review, "如何处理旧筛选条件？");
  expectSlimReview(review.element());
  const expandComposer = page.getByRole("button", { name: "展开输入框" });
  if (expandComposer.elements().length) await expandComposer.click();
  const composer = page.getByTestId("composer-editor");
  await expect.element(composer).toBeVisible();
  await expect.element(page.getByText("输入补充说明，发送后按所选继续修复…")).toBeVisible();
  expectNoHorizontalOverflow();
  expectWithinViewport(composer.element());
  await captureSlim("mobile-slim-zh");
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, source.id);
  await act(() => {
    useRightPanelStore.getState().open(threadRef, "diff");
    useRightPanelStore.getState().setMaximized(threadRef, true);
    useRightPanelStore.getState().close(threadRef);
  });
  const panelState = () =>
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
  expect(panelState().isOpen).toBe(false);
  expect(panelState().maximized).toBe(true);
  await review.getByText(`${reviewPath}:2`, { exact: false }).first().click();
  await vi.waitFor(() => {
    expect(panelState().isOpen).toBe(true);
    expect(panelState().maximized).not.toBe(true);
    expect(panelState().activeSurfaceId).toBe("diff");
  });
  await expect
    .element(page.getByRole("button", { name: `折叠 ${reviewPath}` }))
    .toHaveAttribute("aria-expanded", "true");
});

it("shows the completed receipt and copies its PR summary", async () => {
  const summary = "## 交付摘要\n\n- 保留项目筛选\n- Web 测试通过";
  const commitSha = "e".repeat(40);
  const { app } = await mountReview("review-delivered", {
    phase: "completed",
    statusReason: { code: "ready_for_pr" },
    badge: { color: "green", needsAttention: false, round: 2, maxRounds: 2 },
    findings: [reviewFinding({ disposition: "resolved", resolvedInRound: 2 })],
    deliveryReceipt: {
      target: "pull_request",
      snapshotId: candidate.id,
      commitSha,
      treeOid: candidate.treeOid,
      branch: "task/sidebar-filters",
      pushedRemote: null,
      prSummaryMarkdown: summary,
      completedAt: "2026-11-01T00:00:00.000Z",
    },
  });
  await using _app = app;
  using copied = vi.spyOn(navigator.clipboard, "writeText").mockResolvedValue(undefined);
  const review = page.getByTestId("task-loop-review");
  await expect.element(review).toBeVisible();
  await expect.element(page.getByTestId("task-loop-progress")).toBeVisible();
  expectCollapsedProgress(page.getByTestId("task-loop-progress").element());
  expectSlimReview(review.element());
  await expectTextContaining(review, "独立审查已过");
  await captureSlim("delivery-receipt-slim-zh");
  await review.getByText("查看详情", { exact: true }).click();
  await expectTextContaining(review, commitSha.slice(0, 7));
  await expectTextContaining(review, "task/sidebar-filters");
  await expectTextContaining(review, "Web 测试");
  expect(review.element().textContent).not.toContain("·");
  await review.getByRole("button", { name: "复制 PR / Gitee 摘要" }).click();
  await vi.waitFor(() => expect(copied).toHaveBeenCalledWith(summary));
});

it("uses the run workspace for the diff when the execution thread is not in the loaded shell", async () => {
  const source = {
    ...chineseThread("task-loop-fallback-source", "分页未载入的执行线程"),
    worktreePath: "/workspace/fallback-source",
  };
  const execution = {
    ...chineseThread("task-loop-fallback-execution", "分页中的执行线程", 0),
    olderSettled: true as const,
    worktreePath: "/workspace/fallback-execution",
  };
  const run = taskLoopRun(source.id, {
    phase: "developing",
    statusReason: { code: "running" },
    badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 2 },
    executionThreadId: execution.id,
    worktreePath: "/workspace/fallback-execution",
  });
  const { app, diff } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, execution],
    runs: [run],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress.getByText("正在等待模型响应…")).toBeVisible();
  expect(
    appAtomRegistry.get(
      environmentThreadShells.threadWorkspaceAtom(scopeThreadRef(ENVIRONMENT_ID, execution.id)),
    ),
  ).toBeNull();
  await vi.waitFor(() =>
    expect(diff.previews.some((input) => input.cwd === "/workspace/fallback-execution")).toBe(true),
  );
  await expect.element(page.getByText("execution-only.ts", { exact: false }).first()).toBeVisible();
});

it("shows a paused model error and saves the corrected reviewer before resuming", async () => {
  const thread = chineseThread("task-loop-fix-model", "更换不可用的审查模型");
  const run = taskLoopRun(thread.id, {
    phase: "paused",
    statusReason: { code: "model_unavailable" },
    card: null,
    questions: [],
  });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress.getByRole("status")).toHaveTextContent("请选择可用的模型。");
  await progress.getByRole("button", { name: "调整预设" }).click();
  await page.getByRole("combobox", { name: "审查搭档" }).click();
  await page.getByRole("option", { name: /@Review/ }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await userEvent.keyboard("{Escape}");
  await page.getByRole("button", { name: "保存并恢复" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resume).toHaveLength(1));
  expect(taskLoops.calls.update).toMatchObject([
    {
      runId: run.id,
      expectedRevision: run.revision,
      config: { reviewerPresetId: developerPreset.id },
    },
  ]);
  expect(taskLoops.calls.resume[0]).toEqual({ runId: run.id, expectedRevision: run.revision + 1 });
});

it("keeps the isolation error and its adjustment action readable at 390px", async () => {
  const thread = chineseThread("task-loop-isolation", "更换审查搭档");
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    width: 390,
    height: 844,
    requireComposerVisible: false,
    runs: [
      taskLoopRun(thread.id, { phase: "paused", statusReason: { code: "isolation_unavailable" } }),
    ],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  const status = progress.getByRole("status");
  await expect.element(status).toHaveTextContent("没有可用的只读审查模型，请更换预设。");
  expectWithinViewport(progress.getByRole("button", { name: "调整预设" }).element());
  expectExpandedProgress(progress.element());
  expectNoHorizontalOverflow();
});

it("links a failed setup to model presets and offers a fresh retry", async () => {
  const thread = chineseThread("task-loop-missing-preset", "搭档预设已删除");
  const { app, router } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [taskLoopRun(thread.id, { phase: "failed", statusReason: { code: "preset_missing" } })],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect
    .element(progress.getByRole("status"))
    .toHaveTextContent("请选择仍然可用的模型预设。");
  await expect.element(progress.getByRole("button", { name: "继续" })).toBeVisible();
  await progress.getByRole("button", { name: "管理预设…" }).click();
  await vi.waitFor(() => expect(router.state.location.pathname).toBe("/settings/presets"));
});

it("closes a failed task-loop alert", async () => {
  const source = chineseThread("task-loop-failed", "失败任务");
  const run = taskLoopRun(source.id, {
    phase: "failed",
    statusReason: { code: "execution_failed" },
  });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source],
    runs: [run],
  });
  await using _app = app;
  await page
    .getByTestId("task-loop-progress")
    .getByRole("button", { name: "取消", exact: true })
    .click();
  await vi.waitFor(() => expect(taskLoops.calls.cancel).toHaveLength(1));
  expect(taskLoops.calls.cancel[0]).toMatchObject({
    runId: run.id,
    expectedRevision: run.revision,
  });
  await expect.element(page.getByTestId("task-loop-progress")).not.toBeInTheDocument();
});

it("retries a zero-turn execution from the saved plan after reopening the chat", async () => {
  const thread = chineseThread("task-loop-retry-failed", "重试失败任务", 0);
  const run = taskLoopRun(thread.id, {
    phase: "failed",
    statusReason: { code: "execution_failed" },
    card: {
      ...taskCard,
      goal: "编辑后确认的筛选规则。",
      nonGoals: [],
      codeAnchors: [],
      cardRevision: 2,
    },
    questions: [],
  });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  await page.getByTestId("task-loop-progress").getByRole("button", { name: "继续" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input).toMatchObject({
    sourceThreadId: thread.id,
    draftText: `# ${taskCard.title}\n\n编辑后确认的筛选规则。\n\n## 验收标准\n\n- ${taskCard.acceptance[0]}`,
  });
  expect(taskLoops.calls.resume).toHaveLength(0);
});

it.each(["retry", "cancel"] as const)(
  "blocks a second challenge from the composer during %s",
  async (action) => {
    const thread = chineseThread(`task-loop-pending-${action}`, "等待操作完成");
    const run = taskLoopRun(thread.id, {
      phase: "failed",
      statusReason: { code: "execution_failed" },
    });
    const { app, taskLoops } = await mount({
      path: `/${ENVIRONMENT_ID}/${thread.id}`,
      threads: [thread],
      runs: [run],
    });
    await using _app = app;
    const pending = Promise.withResolvers<TaskLoopRun>();
    const request = vi.fn(() => Effect.promise(() => pending.promise));
    using _held = answerRpc(
      action === "retry" ? WS_METHODS.taskLoopChallenge : WS_METHODS.taskLoopCancel,
      request,
    );
    const entry = page.getByRole("button", { name: "任务流", exact: true });
    await expect.element(entry).toBeEnabled();
    await page
      .getByTestId("task-loop-progress")
      .getByRole("button", {
        name: action === "retry" ? "继续" : "取消",
        exact: true,
      })
      .click();
    await vi.waitFor(() => expect(request).toHaveBeenCalledOnce());
    if (action === "retry") await expect.element(entry).not.toBeInTheDocument();
    else await expect.element(entry).toBeDisabled();
    await page.getByTestId("composer-editor").click();
    await userEvent.keyboard("{Alt>}{Shift>}k{/Shift}{/Alt}");
    expect(request).toHaveBeenCalledOnce();
    expect(taskLoops.calls.challenge).toHaveLength(0);
    const next =
      action === "retry"
        ? taskLoopRun(thread.id, { id: "retried" })
        : taskLoopRun(thread.id, { phase: "cancelled", revision: run.revision + 1 });
    pending.resolve(next);
    taskLoops.publish(next);
    await expect.element(page.getByTestId("task-loop-progress")).not.toBeInTheDocument();
  },
);

it("retries a failed challenge with the original unsent requirement", async () => {
  const thread = chineseThread("task-loop-retry-requirement", "重试需求整理");
  const requirement = "保留原有项目筛选，并兼容旧线程。";
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    challengeResult: (_input, index) =>
      index === 0
        ? {
            phase: "failed",
            statusReason: { code: "challenge_failed" },
            card: null,
            questions: [],
          }
        : {},
  });
  await using _app = app;
  await typeDraft(requirement);
  await openTaskLoopMenu();
  await page.getByRole("menuitem", { name: "整理方案", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  const first = taskLoops.calls.challenge[0]!;
  expect(first.input).toMatchObject({ sourceThreadId: thread.id, draftText: requirement });
  await vi.waitFor(() => expect(taskLoops.runs()[0]?.phase).toBe("failed"));
  expect(taskLoops.runs()[0]).not.toHaveProperty("draftText");
  await page.getByTestId("task-loop-progress").getByRole("button", { name: "继续" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(2));
  const retry = taskLoops.calls.challenge[1]!;
  expect(retry.input).toMatchObject({ sourceThreadId: thread.id, draftText: requirement });
  expect(retry.input.requestId).not.toBe(first.input.requestId);
  expect(retry.runId).not.toBe(first.runId);
  expect(taskLoops.calls.resume).toHaveLength(0);
  expect(taskLoops.calls.cancel).toHaveLength(0);
  expect(
    dispatchedCommands().filter((command) => command.type === "message.dispatch"),
  ).toHaveLength(0);
  await expect.element(page.getByTestId("task-loop-plan-card")).toBeVisible();

  const ready = taskLoops.runs()[0]!;
  const editedGoal = "执行前更新过的方案。";
  taskLoops.publish({
    ...ready,
    revision: ready.revision + 1,
    phase: "failed",
    statusReason: { code: "execution_failed" },
    card: { ...taskCard, goal: editedGoal, cardRevision: 2 },
    throughMessageId: historyThrough(thread.id, 2),
  });
  await page.getByTestId("task-loop-progress").getByRole("button", { name: "继续" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(3));
  expect(taskLoops.calls.challenge[2]?.input).toMatchObject({
    throughMessageId: historyThrough(thread.id, 2),
    draftText: expect.stringContaining(editedGoal),
  });
});

it("shows only attention and running dots, retaining regular rows and hiding execution rows", async () => {
  const amber = chineseThread("task-loop-amber", "等待拍板");
  const blue = chineseThread("task-loop-blue", "正在开发");
  const violet = chineseThread("task-loop-violet", "检查任务");
  const green = chineseThread("task-loop-green", "已完成任务");
  const plain = chineseThread("task-loop-plain", "普通对话");
  const execution = chineseThread("task-loop-internal", "内部执行重复行", 0);
  const runs = [
    taskLoopRun(green.id, {
      phase: "completed",
      badge: { color: "green", needsAttention: false, round: 1, maxRounds: 2 },
    }),
    taskLoopRun(violet.id, {
      phase: "checking",
      badge: { color: "violet", needsAttention: false, round: 1, maxRounds: 2 },
    }),
    taskLoopRun(blue.id, {
      phase: "developing",
      executionThreadId: execution.id,
      badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 2 },
    }),
    taskLoopRun(amber.id),
  ];
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${amber.id}`,
    threads: [amber, blue, violet, green, plain, execution],
    runs,
  });
  await using _app = app;
  await expect.element(page.getByTestId("task-loop-filters")).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /^自动闭环/ })).not.toBeInTheDocument();
  await expect.element(page.getByRole("button", { name: /^待拍板/ })).not.toBeInTheDocument();
  await expect.element(page.getByText(execution.title)).not.toBeInTheDocument();
  for (const [thread, color] of [
    [amber, "amber"],
    [blue, "blue"],
    [violet, "blue"],
  ] as const) {
    const row = page
      .getByText(thread.title, { exact: true })
      .first()
      .element()
      .closest("[data-thread-item]");
    expect(row).not.toBeNull();
    const selector = `[data-task-loop-color="${color}"]`;
    const marker = row?.matches(selector) ? row : row?.querySelector<HTMLElement>(selector);
    expect(marker, `${thread.title} has a ${color} marker`).not.toBeNull();
    expect(row?.querySelectorAll("[data-task-loop-color]")).toHaveLength(1);
    const reason = marker?.getAttribute("aria-label")?.trim();
    expect(reason).toBeTruthy();
    expect(
      marker
        ?.getAnimations()
        .some((animation) => animation.effect?.getTiming().iterations === Infinity),
    ).toBe(false);
    await page.elementLocator(marker!).hover();
    // SharedTooltip starts its hover timer on the first pointer move inside the trigger.
    const rect = marker!.getBoundingClientRect();
    const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
    await cdp().send("Input.dispatchMouseEvent", {
      type: "mouseMoved",
      x: frame.left + rect.left + rect.width / 2 + 1,
      y: frame.top + rect.top + rect.height / 2,
    });
    await vi.waitFor(() => {
      expect(
        Array.from(document.querySelectorAll('[data-slot="tooltip-popup"]'))
          .filter((item) => item.getClientRects().length)
          .map((item) => item.textContent),
      ).toContain(reason);
    });
    await page.elementLocator(marker!).unhover();
  }
  await expect.element(page.getByText(green.title, { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText(plain.title, { exact: true })).toBeVisible();
  const completedRow = page
    .getByText(green.title, { exact: true })
    .first()
    .element()
    .closest("[data-thread-item]");
  expect(completedRow?.querySelector("[data-task-loop-color]")).toBeNull();
});

it("returns to chat with a quoted plan selection from the 390px sheet", async () => {
  const thread = chineseThread("task-loop-mobile-quote", "手机查看方案");
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [taskLoopRun(thread.id)],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  await card.getByRole("button", { name: "查看详情" }).click();
  const panel = page.getByTestId("task-loop-plan-panel");
  await expect.element(panel).toBeVisible();
  await selectPlanText(panel.getByTestId("task-loop-markdown").element(), "保持原有排序");
  await page.getByRole("button", { name: "引用追问" }).click();
  const threadRef = scopeThreadRef(ENVIRONMENT_ID, thread.id);
  await vi.waitFor(() => {
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
    expect(state.isOpen).toBe(false);
  });
  await expect.element(panel).not.toBeInTheDocument();
  const composer = page.getByTestId("composer-editor");
  await expect.element(composer).toBeVisible();
  await expectTextContaining(composer, "保持原有排序");
  expectNoHorizontalOverflow();
});

it("keeps the plan and launched capsule usable without clipping at 390×844", async () => {
  const thread = chineseThread("task-loop-mobile", "移动端任务");
  const run = taskLoopRun(thread.id, { throughMessageId: historyThrough(thread.id, 2) });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card).toBeVisible();
  await expect.element(card.getByText("需要保留已有筛选条件吗？")).toBeVisible();
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "筛选规则");
  await expect.element(card.getByRole("button", { name: "查看详情" })).toBeVisible();
  expectWithinViewport(card.getByRole("button", { name: "查看详情" }).element());
  await expect.element(page.getByTestId("task-loop-control")).not.toBeInTheDocument();
  expectWithinViewport(card.getByRole("button", { name: "高级设置" }).element());
  expectNoHorizontalOverflow();
  await capture("mobile-390-zh");
  await card.getByText("保留并组合已有筛选").click();
  const launch = card.getByTestId("task-loop-confirm");
  launch.element().scrollIntoView({ block: "center", inline: "nearest" });
  await expect.element(launch).toBeVisible();
  expectWithinViewport(launch.element());
  await launch.click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  await expect.element(card).toBeVisible();
  await card.getByRole("button", { name: "展开全文" }).click();
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "筛选规则");
  expectNoHorizontalOverflow();
  progress.element().scrollIntoView({ block: "center", inline: "nearest" });
  await vi.waitFor(() => expectExpandedProgress(progress.element()));
  expectNoHorizontalOverflow();
  for (const action of ["查看差异", "停止"]) {
    const button = progress.getByRole("button", { name: action, exact: true });
    await expect.element(button).toBeVisible();
    expectWithinViewport(button.element());
  }
  await page.getByRole("button", { name: "展开输入框" }).click();
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  expectNoHorizontalOverflow();
});

it("keeps the task menu usable below the full-width mobile prompt", async () => {
  const thread = chineseThread("task-loop-mobile-actions", "移动端已有对话");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  const collapsed = document.querySelector('[data-chat-composer-mobile-collapsed="true"]');
  expect(collapsed).not.toBeNull();
  await expect.element(page.getByRole("button", { name: "任务流", exact: true })).toBeEnabled();
  const control = page.getByTestId("task-loop-control").element();
  expect(control.querySelectorAll("button").length + Number(control.matches("button"))).toBe(1);
  const prompt = page.getByRole("button", { name: "展开输入框" }).element().getBoundingClientRect();
  expect(prompt.width).toBeGreaterThan(300);
  expect(
    page.getByTestId("task-loop-control").element().getBoundingClientRect().top,
  ).toBeGreaterThanOrEqual(prompt.bottom);
  expectNoHorizontalOverflow();
  await openTaskLoopMenu();
  const direct = page.getByRole("menuitem", { name: "直接开工", exact: true });
  const review = page.getByRole("menuitem", { name: "直接审查当前改动", exact: true });
  await expectMenuItemEnabled(direct, false);
  await expectMenuItemEnabled(review, true);
  expectWithinViewport(direct.element());
  expectWithinViewport(review.element());
  const menu = review.element().closest('[data-slot="menu-popup"]');
  expect(menu).not.toBeNull();
  expectWithinViewport(menu!);
  expectNoHorizontalOverflow();
  await page.getByRole("menuitem", { name: "默认模型与规则", exact: true }).click();
  const reviewer = page.getByRole("combobox", { name: "审查搭档" });
  await expect.element(reviewer).toBeVisible();
  const submenu = reviewer.element().closest('[data-slot="menu-sub-content"]');
  expect(submenu).not.toBeNull();
  expectWithinViewport(submenu!);
  await reviewer.click();
  await page.getByRole("option", { name: /@Review/ }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await userEvent.keyboard("{Escape}");
  await expect
    .element(page.getByRole("combobox", { name: "审查搭档" }))
    .toHaveTextContent("@Astra");
  expect(document.querySelector('[data-chat-composer-mobile-collapsed="true"]')).not.toBeNull();
  await userEvent.keyboard("{Escape}");
  await expect.element(reviewer).not.toBeInTheDocument();
  await page.getByRole("menuitem", { name: "整理方案", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input.sourceThreadId).toBe(thread.id);
  expect(taskLoops.calls.challenge[0]?.input.config?.reviewerPresetId).toBe(developerPreset.id);
  expect(taskLoops.calls.launch).toHaveLength(0);
});

it("keeps the ordinary send button working on the collapsed mobile composer", async () => {
  const thread = chineseThread("task-loop-mobile-send", "手机普通发送");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  await page.getByRole("button", { name: "展开输入框" }).click();
  await typeDraft("手机继续讨论");
  await page.getByText(conversationAnswers[1]!).click();
  await vi.waitFor(() =>
    expect(document.querySelector('[data-chat-composer-mobile-collapsed="true"]')).not.toBeNull(),
  );
  await page.getByRole("button", { name: "发送消息", exact: true }).click();
  await vi.waitFor(() =>
    expect(dispatchedCommands()).toContainEqual(
      expect.objectContaining({
        type: "message.dispatch",
        threadId: thread.id,
        text: "手机继续讨论",
      }),
    ),
  );
  expect(taskLoops.calls.challenge).toHaveLength(0);
  expect(taskLoops.calls.launch).toHaveLength(0);
});

const reportParts = [
  {
    id: "api",
    title: "周报数据接口",
    goal: "按项目汇总本周的任务",
    fileScopes: ["server/reports"],
    developerPresetId: developerPreset.id,
  },
  {
    id: "web",
    title: "导出入口与预览",
    goal: "展示导出预览和下载入口",
    fileScopes: ["web/reports"],
    developerPresetId: "opus",
  },
];

async function mountReport(
  stage: "plan" | "running" | "review",
  locked = false,
  editedFile = false,
) {
  const id = "report-" + stage + (locked ? "-locked" : "");
  const turns = stage === "running" ? 3 : 1;
  const thread = threadWithHistory(id, turns);
  const gemini = { ...opus, model: "gemini-test" };
  const source = {
    ...thread,
    title: "导出项目周报",
    items: thread.items.map((item, index) =>
      item.type === "user_message"
        ? {
            ...item,
            text: [
              "在项目页加一个导出周报的入口，下载前可以先预览。",
              "只需要本周已完成和进行中的任务，按项目时区算。",
              "用 Markdown 就好，别把我看不到的任务也导出来。",
            ][Math.floor(index / 2)]!,
          }
        : item.type === "assistant_message"
          ? {
              ...item,
              text: [
                "我核对了现有的项目权限和导出接口。周报会沿用当前项目的访问范围，预览和下载共用同一份数据。",
                "我会以项目时区的周一零点为起点，分两组显示任务，并在预览中标出日期范围。",
                "下载前会再次检查项目权限。接口和预览组件的文件范围已经确认，可以分别实现。",
              ][Math.floor(index / 2)]!,
            }
          : item,
    ),
  };
  const previewExecution = {
    ...executionThread(
      id + "-2",
      "预览执行线程",
      "正在开发周报预览，并检查项目权限。",
      stage === "running",
      internalInstruction,
      opus,
    ),
    ...(stage === "running" ? { activeRun: true as const } : {}),
  };
  const background = [
    {
      ...chineseThread(id + "-0", "主集成线程", 0),
      ...(editedFile ? { worktreePath: "/workspace/report-child-diff" } : {}),
    },
    executionThread(id + "-1", "接口执行线程", "周报接口和下载数据处理已完成。", false),
    editedFile ? withReportFileChange(previewExecution) : previewExecution,
  ];
  const base = taskLoopRun(source.id);
  const run = taskLoopRun(source.id, {
    config: {
      ...base.config,
      useWorktree: true,
      reviewerPresetIds: ["carbon", reviewerPreset.id],
      reviewerPresetId: "carbon",
    },
    throughMessageId: historyThrough(source.id, turns),
    card: {
      ...taskCard,
      title: "预览并导出项目周报",
      goal: "按当前项目汇总本周已完成和进行中的任务。在项目页预览周报，确认后下载 Markdown 文件。",
      nonGoals: [],
      codeAnchors: [],
      acceptance: ["预览和下载的内容一致，且只包含当前用户可见的任务。"],
      subtasks: reportParts,
    },
    questions: [
      {
        id: "week",
        consensusCount: 2,
        question: "周报按哪个时区划分自然周？",
        evidence: "项目成员可能跨时区协作",
        impact: "时区会影响周一零点附近的任务归属",
        selectedOptionId: null,
        customNote: null,
        options: [
          { id: "project", label: "按项目时区", recommended: true },
          { id: "local", label: "按本地时区" },
        ],
      },
    ],
    reviewerSelections: [carbon, gemini],
    reviewPanel: [
      {
        stage: stage === "review" ? "review" : "challenge",
        selection: carbon,
        status: "succeeded",
      },
      {
        stage: stage === "review" ? "review" : "challenge",
        selection: gemini,
        status: "succeeded",
      },
      ...(stage === "review"
        ? [
            {
              stage: "review" as const,
              selection: { ...opus, model: "Luna" },
              status: "timed_out" as const,
            },
          ]
        : []),
    ],
    ...(stage === "plan"
      ? {}
      : {
          phase: stage === "review" ? ("awaiting_decision" as const) : ("developing" as const),
          statusReason: {
            code: stage === "review" ? ("review_decision" as const) : ("running" as const),
          },
          executionThreadId: background[0]!.id,
          branch: "task/report",
          worktreePath: editedFile ? "/workspace/report-child-diff" : "/workspace/report",
          badge: {
            color: stage === "review" ? ("amber" as const) : ("blue" as const),
            round: 1,
            maxRounds: 2,
            needsAttention: stage === "review",
          },
          subtaskRuns: reportParts.map((part, i) => ({
            ...part,
            developerSelection: i === 0 ? base.developerSelection! : opus,
            executionThreadId: background[i + 1]!.id,
            branch: "task/" + part.id,
            worktreePath: "/workspace/" + part.id,
            commandId: CommandId.make("command-" + part.id),
            messageId: MessageId.make("message-" + part.id),
            runtimeMode: base.runtimeMode,
            status: i === 0 || stage === "review" ? ("completed" as const) : ("running" as const),
            changedPaths: i === 0 ? ["server/reports/data.ts", "server/reports/export.ts"] : [],
          })),
        }),
    ...(stage === "review"
      ? {
          latestSnapshot: { ...candidate, round: 1 },
          localChecks: [reviewCheck({ round: 1 })],
          findings: [
            reviewFinding({
              round: 1,
              kind: "decision",
              title: "预览后任务有更新，下载哪一版？",
              path: "web/reports/export.ts",
              line: 42,
              reason: "当前下载会重新拉取任务。",
              impact: "用户可能拿到与预览不同的周报。",
              optionA: "保留预览版本",
              optionB: "刷新预览后再下载",
              reviewers: [carbon, gemini],
            }),
            reviewFinding({
              round: 1,
              id: "permission",
              title: "下载时需要重新校验项目权限",
              path: "server/reports/download.ts",
              line: 18,
              reason: "成员在预览后可能失去项目权限。",
              impact: "下载前应再次确认访问权限。",
            }),
          ],
        }
      : {}),
  });
  const mounted = await mount({
    path: "/" + ENVIRONMENT_ID + "/" + source.id,
    threads: stage === "plan" ? [source] : [source, ...background],
    runs: [run],
    width: 1440,
    height: 900,
    withOpus: true,
    ...(locked
      ? {
          managedPolicy: {
            organization: "测试组织",
            lockedSettings: ["taskLoopDefaults.developerPresetId"],
          },
        }
      : {}),
  });
  await act(() => useRightPanelStore.getState().close(scopeThreadRef(ENVIRONMENT_ID, source.id)));
  return { ...mounted, run, background };
}

async function captureReport(name: string) {
  await document.fonts.ready;
  expectNoHorizontalOverflow();
  await page.screenshot({ path: "../../../../.t3/task-loop-ui/m2-4/" + name + "-zh.png" });
}

it("subtask plan keeps developer choices, clears the split and submits a single plan", async () => {
  const { app, taskLoops } = await mountReport("plan");
  await using _app = app;
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card.getByText("2 位共识")).toBeVisible();
  const single = card.getByRole("button", { name: "改回单人执行" });
  await expect.element(single).toBeVisible();
  const picker = card.getByRole("combobox", { name: /导出入口与预览/ });
  await vi.waitFor(() => expect(picker.element().textContent?.trim()).toBe("Opus"));
  await captureReport("plan-parallel-subtasks");
  await picker.click();
  await page.getByRole("option", { name: "Astra", exact: true }).click();
  await vi.waitFor(() => expect(picker.element().textContent?.trim()).toBe("Astra"));
  await single.click();
  await expect.element(card.getByText("并行拆分")).not.toBeInTheDocument();
  await card.getByRole("radio", { name: /按项目时区/ }).click();
  await card.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.update[0]?.card?.subtasks).toEqual([]));
});

it("subtask plan respects locked developer controls", async () => {
  const { app } = await mountReport("plan", true);
  await using _app = app;
  const picker = page.getByRole("combobox", { name: /导出入口与预览/ });
  await expect.element(picker).toBeDisabled();
  await vi.waitFor(() => expect(picker.element().textContent?.trim()).toBe("Astra"));
});

it("does not show last round's checks and review as the retry progresses", async () => {
  const source = chineseThread("retry-progress", "修复上一轮问题");
  const execution = executionThread("retry-progress-execution", "执行线程", "正在修复问题。");
  const oldSnapshot = { ...candidate, id: "candidate-1", round: 1 };
  const run = taskLoopRun(source.id, {
    phase: "developing",
    statusReason: { code: "running" },
    badge: { color: "blue", needsAttention: false, round: 2, maxRounds: 2 },
    executionThreadId: execution.id,
    latestSnapshot: oldSnapshot,
    localChecks: [reviewCheck({ snapshotId: oldSnapshot.id, round: 1, name: "旧检查" })],
    findings: [reviewFinding({ snapshotId: oldSnapshot.id, round: 1 })],
    reviewPanel: [{ stage: "review", selection: opus, status: "succeeded" }],
  });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, execution],
    runs: [run],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  const expectWaitingForReview = (checkState: "waiting" | "current") => {
    const checks = progressStep(progress.element(), 2);
    const review = progressStep(progress.element(), 3);
    expect(checks.getAttribute("data-state")).toBe(checkState);
    expect(review.getAttribute("data-state")).toBe("waiting");
    expect(checks.textContent).toContain(checkState === "current" ? "正在运行本地检查…" : "等待中");
    expect(review.textContent).toContain("等待中");
    expect(checks.textContent).not.toContain("旧检查");
    expect(review.textContent).not.toContain("已通过");
    expect(review.textContent).not.toContain("检出 1 项");
  };
  await vi.waitFor(() => expectWaitingForReview("waiting"));
  await act(() =>
    taskLoops.publish({
      ...run,
      revision: run.revision + 1,
      phase: "checking",
      statusReason: { code: "checking" },
    }),
  );
  await vi.waitFor(() => expectWaitingForReview("current"));
  await act(() =>
    taskLoops.publish({
      ...run,
      revision: run.revision + 2,
      phase: "checking",
      statusReason: { code: "checking" },
      latestSnapshot: candidate,
    }),
  );
  await vi.waitFor(() => expectWaitingForReview("current"));
});

it("marks decisions, failed reviews and unresolved blockers as needing attention", async () => {
  const { app, run, taskLoops } = await mountReview("review-step-attention", {
    reviewPanel: [{ stage: "review", selection: opus, status: "succeeded" }],
    findings: [],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await userEvent.click(progressToggle(progress.element()));
  await vi.waitFor(() =>
    expect(progressStep(progress.element(), 3).getAttribute("data-state")).toBe("attention"),
  );
  for (const [index, code] of (
    [
      "review_decision",
      "circuit_breaker",
      "review_failed",
      "review_timeout",
      "ready_to_commit",
    ] as const
  ).entries()) {
    await act(() =>
      taskLoops.publish({
        ...run,
        revision: run.revision + index + 1,
        statusReason: { code },
        findings: code === "ready_to_commit" ? [reviewFinding()] : [],
      }),
    );
    await vi.waitFor(() => {
      expect(
        appAtomRegistry.get(
          serverEnvironment.taskLoopByThreadAtom(
            scopeThreadRef(ENVIRONMENT_ID, run.sourceThreadId),
          ),
        )?.statusReason.code,
      ).toBe(code);
      expect(progressStep(progress.element(), 3).getAttribute("data-state")).toBe("attention");
    });
  }
  await act(() =>
    taskLoops.publish({
      ...run,
      revision: run.revision + 10,
      phase: "completed",
      statusReason: { code: "delivered_local" },
      badge: { ...run.badge, color: "green", needsAttention: false },
      findings: [reviewFinding({ disposition: "ignore" })],
    }),
  );
  await vi.waitFor(() => expectCollapsedProgress(progress.element()));
  await userEvent.click(progressToggle(progress.element()));
  await vi.waitFor(() =>
    expect(progressStep(progress.element(), 3).getAttribute("data-state")).toBe("done"),
  );
});

it.each([
  { label: "推送当前分支到 Gitee", action: "commit_and_push" as const },
  { label: "保留本地提交并完成", action: "commit_now" as const },
])(
  "offers $label for a directly reviewed branch already at the snapshot",
  async ({ label, action }) => {
    const config = {
      ...taskLoopRun(ThreadId.make("direct-branch-delivery-config")).config,
      deliveryTarget: "gitee_push" as const,
    };
    const { app, run, taskLoops } = await mountReview(`review-branch-delivery-${action}`, {
      reviewOrigin: "branch",
      executionThreadId: null,
      statusReason: { code: "ready_to_commit" },
      latestSnapshot: { ...candidate, matchesHead: true },
      config,
      findings: [],
    });
    await using _app = app;
    const review = page.getByTestId("task-loop-review");
    await expect.element(review.getByText("确认将当前分支推送到 Gitee")).toBeVisible();
    await expect
      .element(review.getByRole("button", { name: "推送当前分支到 Gitee" }))
      .toBeVisible();
    await expect.element(review.getByRole("button", { name: "保留本地提交并完成" })).toBeVisible();
    await expect
      .element(review.getByRole("button", { name: "提交并推送 Gitee" }))
      .not.toBeInTheDocument();
    await expect
      .element(review.getByRole("button", { name: "确认本地提交" }))
      .not.toBeInTheDocument();
    await review.getByRole("button", { name: label }).click();
    await vi.waitFor(() =>
      expect(taskLoops.calls.resolve[0]).toEqual({
        runId: run.id,
        expectedRevision: run.revision,
        kind: "confirm_delivery",
        action,
      }),
    );
  },
);

it.each([
  { phase: "paused", code: "user_paused" },
  { phase: "failed", code: "execution_failed" },
] as const)("retains the completed development snapshot after $phase", async ({ phase, code }) => {
  const { app, run, taskLoops } = await mountReview(`development-${phase}`, {
    phase,
    statusReason: { code },
    latestSnapshot: candidate,
    findings: [],
  });
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await vi.waitFor(() => {
    const development = progressStep(progress.element(), 1);
    expect(development.getAttribute("data-state")).toBe("done");
    expect(development.textContent).toContain("改动 2 个文件");
  });
  await act(() => taskLoops.publish({ ...run, revision: run.revision + 1, latestSnapshot: null }));
  await vi.waitFor(() =>
    expect(progressStep(progress.element(), 1).getAttribute("data-state")).toBe("attention"),
  );
});

it("keeps parallel development errors visible even after a snapshot exists", async () => {
  const { app, run, taskLoops } = await mountReport("running");
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await act(() =>
    taskLoops.publish({
      ...run,
      revision: run.revision + 1,
      phase: "awaiting_decision",
      statusReason: { code: "subtask_scope_violation" },
      badge: { ...run.badge, color: "amber", needsAttention: true },
      latestSnapshot: { ...candidate, round: 1 },
      subtaskRuns: run.subtaskRuns!.map((child, index) =>
        index === 0
          ? { ...child, status: "failed" as const, scopeViolationPaths: ["web/outside.ts"] }
          : child,
      ),
    }),
  );
  await vi.waitFor(() => expectCollapsedProgress(progress.element()));
  await userEvent.click(progressToggle(progress.element()));
  await vi.waitFor(() =>
    expect(progressStep(progress.element(), 1).getAttribute("data-state")).toBe("attention"),
  );
});

it("opens a parallel child's real tool diff and resets the execution scope for View diff", async () => {
  const diffState = useDiffPanelStore.getState();
  using _restoreDiff = { [Symbol.dispose]: () => useDiffPanelStore.setState(diffState, true) };
  const { app, run, background, taskLoops, diff } = await mountReport("running", false, true);
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  const child = background[2]!;
  const executionRef = scopeThreadRef(ENVIRONMENT_ID, run.executionThreadId!);
  using _itemDetails = answerRpc(
    ORCHESTRATION_V2_WS_METHODS.getTurnItem,
    ({ threadId, itemId }: { threadId: ThreadId; itemId: TurnItemId }) =>
      Effect.succeed({
        item:
          threadId === child.id ? (child.items.find((item) => item.id === itemId) ?? null) : null,
      }),
  );
  await expect.element(progress).toBeVisible();
  const view = progress.getByRole("button", { name: "查看过程", exact: true }).nth(1).element();
  await userEvent.click(view);
  const pane = page.getByTestId("side-thread-pane");
  await expect.element(pane).toHaveAttribute("data-side-chat-pane", child.id);
  await expect.element(pane.getByText("正在开发周报预览，并检查项目权限。")).toBeVisible();
  await pane.getByRole("button", { name: /已运行 1 条命令 和 已更改 1 个文件/ }).click();
  const file = pane.getByRole("button", { name: /preview\.tsx/ });
  await file.click();
  await pane.getByRole("button", { name: "打开差异", exact: true }).click();
  await vi.waitFor(() =>
    expect(
      selectThreadDiffPanelSelection(useDiffPanelStore.getState(), executionRef),
    ).toMatchObject({
      kind: "tool-call",
      threadId: child.id,
      itemId: TurnItemId.make(`${child.id}-file-change`),
    }),
  );
  await expect
    .element(page.getByRole("button", { name: "折叠 web/reports/preview.tsx", exact: true }))
    .toBeVisible();
  await expect
    .element(page.getByText("child worktree only", { exact: false }).first())
    .toBeVisible();

  await act(() =>
    taskLoops.publish({
      ...run,
      revision: run.revision + 1,
      phase: "checking",
      statusReason: { code: "checking" },
      subtaskRuns: run.subtaskRuns!.map((child) => ({ ...child, status: "completed" as const })),
      latestSnapshot: { ...candidate, round: 1, changedPaths: ["src/integrated-report.ts"] },
    }),
  );
  await progress.getByRole("button", { name: "查看差异", exact: true }).click();
  await vi.waitFor(() =>
    expect(selectThreadDiffPanelSelection(useDiffPanelStore.getState(), executionRef).kind).toBe(
      useDiffPanelStore.getState().defaultScope,
    ),
  );
  await vi.waitFor(() =>
    expect(diff.previews.some((input) => input.cwd === "/workspace/report-child-diff")).toBe(true),
  );
  await expect
    .element(page.getByText("integrated-report.ts", { exact: false }).first())
    .toBeVisible();
  await page.getByRole("button", { name: "展开 src/integrated-report.ts" }).click();
  await expect
    .element(page.getByText("showTaskLoop(filter);", { exact: false }).first())
    .toBeVisible();
});

it("shows live parallel activity, opens the matching thread beside the conversation, and stops the group", async () => {
  // Keep the fake execution's elapsed time coherent with its fixed fixture timestamp.
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-17T19:14:28.000Z"));
  const { app, router, run, background, taskLoops } = await mountReport("running");
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress.getByRole("status")).toHaveTextContent("正在并行开发");
  expect(progressToggle(progress.element()).textContent).toContain("1/2 已完成");
  expectExpandedProgress(progress.element());
  await expectTextContaining(page.getByTestId("task-loop-plan-card"), "方案：预览并导出项目周报");
  expect(progress.element().textContent).toMatch(/等待中.*Carbon.*Gemini/);
  expect(progress.element().textContent).not.toContain("·");
  await expectTextContaining(progress, "改动 2 个文件");
  await expectTextContaining(progress, "正在开发周报预览，并检查项目权限。");
  await expectTextContaining(progress, internalInstruction, false);
  for (const thread of background)
    await expect.element(page.getByText(thread.title)).not.toBeInTheDocument();
  const views = progress.getByRole("button", { name: "查看过程", exact: true });
  expect(views.elements()).toHaveLength(2);
  for (const view of views.elements()) expect(view.querySelector("svg")).not.toBeNull();
  await act(() => updateExecutionActivity(background[2]!, "正在开发预览组件，准备联调下载入口。"));
  await expectTextContaining(progress, "正在开发预览组件，准备联调下载入口。");
  await expectTextContaining(progress, internalInstruction, false);
  await page.viewport(390, 844);
  await vi.waitFor(() => expectExpandedProgress(progress.element()));
  expectNoHorizontalOverflow();
  expect(progress.getByRole("button", { name: "查看过程", exact: true }).elements()).toHaveLength(
    2,
  );
  await page.viewport(1440, 900);
  await captureProgress("live-parallel-progress-zh");

  const sourceRef = scopeThreadRef(ENVIRONMENT_ID, run.sourceThreadId);
  const pane = page.getByTestId("side-thread-pane");
  for (const [index, activity] of [
    [0, "周报接口和下载数据处理已完成。"],
    [1, "正在开发预览组件，准备联调下载入口。"],
  ] as const) {
    const button = progress
      .getByRole("button", { name: "查看过程", exact: true })
      .nth(index)
      .element();
    await userEvent.click(button);
    const threadId = background[index + 1]!.id;
    await vi.waitFor(() => {
      const state = selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        sourceRef,
      );
      expect(state.isOpen).toBe(true);
      expect(state.activeSurfaceId).toBe(`thread:${threadId}`);
      expect(state.surfaces).toContainEqual({ id: `thread:${threadId}`, kind: "thread", threadId });
      expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${run.sourceThreadId}`);
    });
    await expect.element(pane).toHaveAttribute("data-side-chat-pane", threadId);
    await expect.element(pane.getByText(activity)).toBeVisible();
    expect(progress.getByRole("button", { name: "查看过程", exact: true }).elements()).toHaveLength(
      2,
    );
  }
  await expect.element(pane.getByText("运行中", { exact: true })).toBeVisible();
  await vi.waitFor(() => {
    const sidebarRows = Array.from(document.querySelectorAll("[data-sidebar-row]"));
    expect(sidebarRows.some((row) => row.textContent?.includes("导出项目周报"))).toBe(true);
    for (const thread of background)
      expect(sidebarRows.some((row) => row.textContent?.includes(thread.title))).toBe(false);
  });
  const command = pane.getByRole("button", { name: /rg -n 'preview\|permission' web\/reports/ });
  await expect.element(command).toHaveAttribute("aria-expanded", "false");
  await command.click();
  await expect.element(command).toHaveAttribute("aria-expanded", "true");
  await expect.element(pane.getByText("web/reports/preview.tsx: 检查预览权限")).toBeVisible();
  await expect
    .element(page.getByText("在项目页加一个导出周报的入口，下载前可以先预览。"))
    .toBeVisible();
  await expect.element(progress).toBeVisible();
  await captureProgress("live-side-thread-zh");
  await progress.getByRole("button", { name: "停止" }).click();
  await vi.waitFor(() => expect(taskLoops.calls.pause).toHaveLength(1));
});

it("collapses when the run needs a decision or completes, and allows reopening", async () => {
  using _now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-03-17T19:14:28.000Z"));
  const { app, run, taskLoops } = await mountReport("running");
  await using _app = app;
  const progress = page.getByTestId("task-loop-progress");
  await expect.element(progress).toBeVisible();
  expectExpandedProgress(progress.element());
  const waiting: TaskLoopRun = {
    ...run,
    revision: run.revision + 1,
    phase: "awaiting_decision",
    statusReason: { code: "review_decision" },
    badge: { color: "amber", needsAttention: true, round: 1, maxRounds: 2 },
    subtaskRuns: (run.subtaskRuns ?? []).map((child, index) => ({
      ...child,
      status: "completed" as const,
      changedPaths:
        index === 0
          ? ["server/reports/data.ts", "server/reports/export.ts"]
          : ["web/reports/preview.tsx"],
    })),
    reviewPanel: [
      { stage: "review", selection: carbon, status: "succeeded" },
      { stage: "review", selection: { ...opus, model: "gemini-test" }, status: "succeeded" },
    ],
    latestSnapshot: {
      ...candidate,
      round: 1,
      changedPaths: ["server/reports/export.ts", "web/reports/preview.tsx"],
    },
    localChecks: [reviewCheck({ round: 1 })],
    findings: [
      reviewFinding({
        round: 1,
        kind: "decision",
        severity: "medium",
        title: "预览后任务有更新，下载哪一版？",
        path: "web/reports/export.ts",
        line: 42,
        reason: "当前下载会重新拉取任务。",
        impact: "用户可能拿到与预览不同的周报。",
        optionA: "保留预览版本",
        optionB: "刷新预览后再下载",
        reviewers: [carbon, { ...opus, model: "gemini-test" }],
      }),
    ],
  };
  await act(() => taskLoops.publish(waiting));
  await vi.waitFor(() => expectCollapsedProgress(progress.element()));
  await expect.element(progress.getByRole("status")).toHaveTextContent("查看执行过程");
  expect(progress.element().textContent).not.toContain("·");
  await expect.element(page.getByTestId("task-loop-review")).toBeVisible();
  expectSlimReview(page.getByTestId("task-loop-review").element());
  await captureProgress("collapsed-with-decision-zh");
  await userEvent.click(progressToggle(progress.element()));
  expectExpandedProgress(progress.element());

  await act(() =>
    taskLoops.publish({
      ...waiting,
      revision: waiting.revision + 1,
      phase: "completed",
      statusReason: { code: "delivered_local" },
      badge: { color: "green", needsAttention: false, round: 1, maxRounds: 2 },
      deliveryReceipt: {
        target: "local_commit",
        snapshotId: candidate.id,
        commitSha: "e".repeat(40),
        treeOid: candidate.treeOid,
        branch: "task/report",
        pushedRemote: null,
        prSummaryMarkdown: "## 周报交付\n\n- 支持预览和下载",
        completedAt: "2026-11-01T00:00:00.000Z",
      },
    }),
  );
  await vi.waitFor(() => expectCollapsedProgress(progress.element()));
  await expect.element(progress.getByRole("status")).toHaveTextContent("查看执行过程");
  expect(progress.element().textContent).not.toContain("·");
  await userEvent.click(progressToggle(progress.element()));
  expectExpandedProgress(progress.element());
});

it("subtask review sends cross-review decisions through the chat composer", async () => {
  const { app, taskLoops } = await mountReport("review");
  await using _app = app;
  const review = page.getByTestId("task-loop-review");
  await expect.element(review.getByText("2 位共识")).toBeVisible();
  await expect.element(review.getByText(/1 个审查模型未返回有效结果/)).toBeVisible();
  await review.getByRole("radio", { name: /保留预览版本/ }).click();
  await expect.element(page.getByText("输入补充说明，发送后按所选继续修复…")).toBeVisible();
  await captureReport("cross-review-consensus");
  await typeDraft("权限变化时提示重新预览。");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() =>
    expect(taskLoops.calls.resolve[0]).toMatchObject({
      kind: "review_response",
      userGuidance: "权限变化时提示重新预览。",
    }),
  );
});

it.each(["subtask_scope_violation", "subtask_merge_conflict"] as const)(
  "subtask issue handles %s without a review snapshot",
  async (code) => {
    const { app, run, taskLoops } = await mountReview(code, {
      statusReason: { code },
      latestSnapshot: null,
      findings: [],
      localChecks: [],
      ...(code === "subtask_merge_conflict"
        ? { subtaskConflictPaths: ["next/report.ts"] }
        : {
            subtaskRuns: [
              {
                ...reportParts[0]!,
                developerSelection: opus,
                runtimeMode: "full-access",
                branch: "feature",
                worktreePath: "/workspace/api",
                commandId: CommandId.make("cmd"),
                messageId: MessageId.make("msg"),
                executionThreadId: ThreadId.make("api"),
                status: "completed",
                changedPaths: ["web/other.ts"],
                scopeViolationPaths: ["web/other.ts"],
              },
            ],
          }),
    });
    await using _app = app;
    const review = page.getByTestId("task-loop-review");
    const conflict = code === "subtask_merge_conflict";
    await expect
      .element(review.getByText(conflict ? "next/report.ts" : "web/other.ts"))
      .toBeVisible();
    await review
      .getByRole("button", { name: conflict ? "由主开发模型处理并继续" : "改回单人重跑" })
      .click();
    await vi.waitFor(() =>
      expect(taskLoops.calls.resolve[0]).toEqual({
        runId: run.id,
        expectedRevision: run.revision,
        kind: "resolve_subtask_issue",
        action: conflict ? "resolve_with_lead" : "retry_single",
      }),
    );
  },
);
