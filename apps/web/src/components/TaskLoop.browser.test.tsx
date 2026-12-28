import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ReviewDiffPreviewInput } from "@t3tools/contracts/review";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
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
import { appAtomRegistry } from "~/rpc/atomRegistry";
import { useRightPanelStore } from "~/rightPanelStore";
import { serverEnvironment } from "~/state/server";
import { environmentThreadShells } from "~/state/threads";
import {
  ENVIRONMENT_ID,
  PROJECT_ID,
  CLAUDE_PROVIDER,
  CODEX_PROVIDER,
  acceptEmptyThreadLaunch,
  answerRpc,
  dispatchedCommands,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";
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

function chineseThread(id: string, title: string, turns = 2): FakeThread {
  const thread = threadWithHistory(id, turns);
  return {
    ...thread,
    title,
    items: thread.items.map((item, index) =>
      item.type === "user_message"
        ? { ...item, text: `探索需求 ${index + 1}：改进任务筛选。` }
        : item.type === "assistant_message"
          ? { ...item, text: `探索结论 ${index + 1}：先检查现有侧栏。` }
          : item,
    ),
  };
}

function installDiffFixture(isGit = true) {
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
            hasWorkingTreeChanges: isGit,
            workingTree: { rootPath: cwd, files: [], insertions: 2, deletions: 1 },
          },
          remote: { hasUpstream: false, aheadCount: 0, behindCount: 0, pr: null },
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
        const path = ["/workspace/execution", "/workspace/fallback-execution"].includes(input.cwd)
          ? "src/execution-only.ts"
          : "src/source-only.ts";
        return {
          cwd: input.cwd,
          generatedAt: DateTime.makeUnsafe("2026-11-01T00:00:00Z"),
          sources: [
            {
              id: "branch",
              kind: "branch-range" as const,
              title: "任务分支变更",
              baseRef: "main",
              headRef: "task/closed-loop",
              diff: `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -1 +1,2 @@\n-const filter = 'all';\n+const filter = 'attention';\n+showTaskLoop(filter);\n`,
              diffHash: "fixture-diff",
              truncated: false,
              files: [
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
    answerRpc(WS_METHODS.reviewGetDiffFileContents, () =>
      Effect.succeed({
        oldContents: "const filter = 'all';\n",
        newContents: "const filter = 'attention';\nshowTaskLoop(filter);\n",
      }),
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
  isGit?: boolean;
  managedPolicy?: ServerConfig["managedPolicy"];
  requireComposerVisible?: boolean;
  draft?: { id: DraftId; threadId: ThreadId };
}) {
  await using stack = new AsyncDisposableStack();
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  stack.defer(() => page.viewport(viewport.width, viewport.height));
  await page.viewport(options.width ?? 1400, options.height ?? 900);
  const draftState = useComposerDraftStore.getState();
  const rightPanelState = useRightPanelStore.getState();
  stack.defer(() => void useComposerDraftStore.setState(draftState, true));
  stack.defer(() => void useRightPanelStore.setState(rightPanelState, true));
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const taskLoopV1 = options.taskLoopV1 !== false;
  stack.use(
    installFakeEnvironment(options.threads, {
      acceptCommands: true,
      taskLoopV1,
      providers: [CODEX_PROVIDER, CLAUDE_PROVIDER],
      settings: {
        modelPresets: [developerPreset, reviewerPreset],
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
    installTaskLoops(options.runs, (threadId) =>
      threadLaunches.some(
        (input) => input.threadId === threadId && input.initialMessage === undefined,
      ),
    ),
  );
  const diff = stack.use(installDiffFixture(options.isGit));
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
    ).toEqual([developerPreset, reviewerPreset]),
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
    "task-loop-challenge",
    "task-loop-card",
    "task-loop-runway",
    "task-loop-filters",
  ]) {
    const element = document.querySelector<HTMLElement>(`[data-testid="${id}"]`);
    if (element)
      expect(element.scrollWidth, `${id} overflows`).toBeLessThanOrEqual(element.clientWidth + 1);
  }
}

function expectRunwayAlignedWithComposer() {
  const runway = document.querySelector<HTMLElement>('[data-testid="task-loop-runway"]');
  const composer = document.querySelector<HTMLElement>('[data-chat-composer-main-surface="true"]');
  expect(runway).not.toBeNull();
  expect(composer).not.toBeNull();
  const runwayBounds = runway!.getBoundingClientRect();
  const composerBounds = composer!.getBoundingClientRect();
  expect(Math.abs(runwayBounds.left - composerBounds.left)).toBeLessThanOrEqual(1);
  expect(Math.abs(runwayBounds.right - composerBounds.right)).toBeLessThanOrEqual(1);
}

async function capture(name: string) {
  await page.screenshot({ path: `../../../../.t3/task-loop-ui/${name}.png` });
}

it("creates an empty thread before challenging a zero-turn draft", async () => {
  const draft = {
    id: DraftId.make("task-loop-draft-challenge"),
    threadId: ThreadId.make("task-loop-empty-challenge"),
  };
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/draft/${draft.id}`,
    draft,
    threads: [],
  });
  await using _app = app;
  await typeDraft("改进侧栏任务筛选");
  await page.getByTestId("task-loop-challenge").click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]).toMatchObject({
    created: true,
    input: { sourceThreadId: draft.threadId, draftText: "改进侧栏任务筛选" },
  });
  expectNoOrdinaryMessage(threadLaunches, draft.threadId);
  await expect.element(page.getByTestId("task-loop-desk")).toBeVisible();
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
  await page.getByTestId("task-loop-launch").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.launch[0]).toMatchObject({
    created: true,
    input: { sourceThreadId: draft.threadId, requirement: "改进侧栏任务筛选" },
  });
  expect(taskLoops.calls.challenge).toHaveLength(0);
  expectNoOrdinaryMessage(threadLaunches, draft.threadId);
});

it("shows the challenge and launches the edited card using the update response revision", async () => {
  const thread = chineseThread("task-loop-card-source", "任务筛选设计");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  const challenge = page.getByTestId("task-loop-challenge");
  await expect.element(challenge).toHaveTextContent("挑刺 & 洗任务卡");
  await challenge.click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  const card = page.getByTestId("task-loop-card");
  await expect.element(card).toBeVisible();
  await expect.element(page.getByText("需要保留已有筛选条件吗？")).toBeVisible();
  const questionBox = page.getByText("需要保留已有筛选条件吗？").element().getBoundingClientRect();
  const cardBox = card.element().getBoundingClientRect();
  expect(questionBox.left).toBeLessThan(cardBox.left);
  const title = card.getByRole("textbox", { name: "标题" });
  expect(title.element()).toBeInstanceOf(HTMLInputElement);
  await userEvent.fill(title, "按任务状态筛选侧栏线程");
  const goal = card.getByRole("textbox", { name: "任务详情" });
  const keep = page.getByText("保留并组合已有筛选");
  await keep.click();
  const selected = `${taskCard.goal}\n保留已有的项目筛选条件。`;
  await expect.element(goal).toHaveValue(selected);
  await page.getByText("替换已有筛选").click();
  await expect.element(goal).toHaveValue(taskCard.goal);
  await keep.click();
  await expect.element(goal).toHaveValue(selected);
  await expect.element(card.getByText("范围", { exact: true })).not.toBeInTheDocument();
  expectNoHorizontalOverflow();
  await capture("challenge-card-zh");
  const acceptance = Array.from({ length: 16 }, (_, index) => `项目 ${index} 的筛选结果正确`);
  const contracts = Array.from({ length: 16 }, (_, i) => `  project_${i}: boolean`);
  const edited = `${selected}\n\n接口约定\n${contracts.join("\n")}\n\n示例数据\n`.padEnd(
    24_000,
    "x",
  );
  await userEvent.fill(goal, edited);
  await userEvent.fill(card.getByRole("textbox", { name: "验收标准" }), acceptance.join("\n"));
  expect(card.element().textContent).not.toMatch(
    /\/8 (行|lines)|指令越长越易跑偏|Long instructions/,
  );
  expect(getComputedStyle(goal.element()).resize).toBe("none");
  expect(goal.element().scrollHeight).toBeGreaterThan(goal.element().clientHeight);
  expectNoHorizontalOverflow();
  await page.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.update).toHaveLength(1);
  expect(taskLoops.calls.update[0]).toMatchObject({
    expectedRevision: 1,
    card: { title: "按任务状态筛选侧栏线程", goal: edited, scope: [], acceptance },
    answers: [{ id: "scope", selectedOptionId: "keep" }],
  });
  expect(taskLoops.calls.launch[0]?.input).toMatchObject({
    runId: `loop-${thread.id}`,
    expectedRevision: 2,
  });
  const runway = page.getByTestId("task-loop-runway");
  await runway.getByRole("button", { name: /任务卡/ }).click();
  const panel = page.getByTestId("task-loop-summary");
  const summary = panel.element();
  const body = panel.getByText("接口约定", { exact: false }).element();
  expect(getComputedStyle(body).whiteSpace).toBe("pre-wrap");
  expect(summary.textContent).toContain(edited);
  expect(summary.textContent).toContain(taskCard.nonGoals[0]);
  expect(summary.textContent).toContain(acceptance.at(-1));
  expect(summary.textContent).toContain("代码锚点");
  expect(summary.clientHeight).toBeLessThan(window.innerHeight * 0.4);
  expect(summary.scrollWidth).toBeLessThanOrEqual(summary.clientWidth);
  expect(summary.scrollHeight).toBeGreaterThan(summary.clientHeight);
  summary.scrollTop = summary.scrollHeight;
  expect(summary.scrollTop).toBeGreaterThan(0);
  expectNoHorizontalOverflow();
});

it("challenges existing conversation instead of launching an empty requirement", async () => {
  const thread = chineseThread("task-loop-empty-existing", "先核对历史需求");
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  await page.getByTestId("task-loop-launch").click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input.sourceThreadId).toBe(thread.id);
  expect(taskLoops.calls.launch).toHaveLength(0);
  expect(threadLaunches).toHaveLength(0);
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
  await page.getByRole("button", { name: "微调闭环配方" }).click();
  await page.getByRole("combobox", { name: "挑刺与审查搭档" }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await page.getByRole("combobox", { name: "审查处理模式" }).click();
  await page.getByRole("option", { name: "每轮先停" }).click();
  await page.getByRole("switch", { name: "独立分支" }).click();
  await page.getByRole("button", { name: "微调闭环配方" }).click();
  await page.getByTestId("task-loop-launch").click();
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

it("disables policy-locked recipe choices", async () => {
  const thread = chineseThread("task-loop-managed", "组织管理的任务");
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    managedPolicy: {
      organization: "测试组织",
      lockedSettings: ["taskLoopDefaults.reviewerPresetId", "taskLoopDefaults.reviewMode"],
    },
  });
  await using _app = app;
  await page.getByRole("button", { name: "微调闭环配方" }).click();
  await expect.element(page.getByRole("combobox", { name: "开发搭档" })).toBeEnabled();
  await expect.element(page.getByRole("combobox", { name: "挑刺与审查搭档" })).toBeDisabled();
  await expect.element(page.getByRole("combobox", { name: "审查处理模式" })).toBeDisabled();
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
  await page.getByRole("button", { name: "微调闭环配方" }).click();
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
  await expect.element(page.getByTestId("task-loop-card")).toBeVisible();
  await page.getByTestId("task-loop-confirm").click();
  await expect
    .element(page.getByRole("alert"))
    .toHaveTextContent("请为每个问题选择一项或填写补充说明。");
  expect(taskLoops.calls.update).toHaveLength(0);
  expect(taskLoops.calls.launch).toHaveLength(0);
});

it("routes collapsed mobile launch through the challenge for an empty existing chat", async () => {
  const thread = chineseThread("task-loop-mobile-launch", "移动端发车");
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  await expect.element(page.getByTestId("task-loop-launch")).toBeEnabled();
  await page.getByTestId("task-loop-launch").click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input.sourceThreadId).toBe(thread.id);
  expect(taskLoops.calls.launch).toHaveLength(0);
});

it("shows legacy scope read-only and uses the full card width when there are no questions", async () => {
  const thread = chineseThread("task-loop-no-questions", "无盲区的任务");
  const legacy = { ...taskCard, goal: "优化侧栏", scope: ["添加状态筛选", "保留线程原有排序"] };
  const run = taskLoopRun(thread.id, { questions: [], card: legacy });
  const { app, taskLoops } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
  });
  await using _app = app;
  await expect.element(page.getByText("已核对代码库，未见关键盲区")).toBeVisible();
  await expect.element(page.getByText("盲区快答")).not.toBeInTheDocument();
  const desk = page.getByTestId("task-loop-desk").element().getBoundingClientRect();
  const card = page.getByTestId("task-loop-card").element().getBoundingClientRect();
  expect(card.width).toBeGreaterThan(desk.width * 0.9);
  await expect.element(page.getByText("保留线程原有排序", { exact: false })).toBeVisible();
  await expect.element(page.getByRole("textbox", { name: "范围" })).not.toBeInTheDocument();
  await userEvent.fill(page.getByRole("textbox", { name: "任务详情" }), "优化侧栏筛选");
  await page.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.update[0]?.card).toMatchObject({
    goal: "优化侧栏筛选",
    scope: legacy.scope,
  });
  await page
    .getByTestId("task-loop-runway")
    .getByRole("button", { name: /任务卡/ })
    .click();
  expect(page.getByTestId("task-loop-summary").element().textContent).toContain(
    legacy.scope.join("\n"),
  );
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
  await expect.element(page.getByTestId("task-loop-challenge")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-launch")).not.toBeInTheDocument();
  await expect.element(page.getByTestId("task-loop-filters")).not.toBeInTheDocument();
});

it("follows the execution checkout in the diff while controlling the runway and history", async () => {
  const source = {
    ...chineseThread("task-loop-runway-source", "优化任务筛选"),
    worktreePath: "/workspace/source",
  };
  const execution = {
    ...chineseThread("task-loop-runway-execution", "内部执行线程", 0),
    worktreePath: "/workspace/execution",
  };
  const run = taskLoopRun(source.id, {
    phase: "developing",
    statusReason: { code: "running" },
    badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 2 },
    executionThreadId: execution.id,
    throughMessageId: historyThrough(source.id, 2),
  });
  const { app, taskLoops, diff } = await mount({
    path: `/${ENVIRONMENT_ID}/${source.id}`,
    threads: [source, execution],
    runs: [run],
  });
  await using _app = app;
  const runway = page.getByTestId("task-loop-runway");
  await expect.element(runway).toBeVisible();
  await expect.element(runway.getByText("@Astra")).toBeVisible();
  for (const step of ["任务卡", "开发", "本地检查", "异构审查", "收口"]) {
    await expect.element(runway.getByText(step, { exact: false }).first()).toBeVisible();
  }
  await vi.waitFor(() =>
    expect(diff.previews.some((input) => input.cwd === "/workspace/execution")).toBe(true),
  );
  await expect.element(page.getByText("execution-only.ts", { exact: false }).first()).toBeVisible();
  await page.getByRole("button", { name: "展开 src/execution-only.ts" }).click();
  await expect
    .element(page.getByText("showTaskLoop(filter);", { exact: false }).first())
    .toBeVisible();
  const history = page.getByTestId("task-loop-history");
  await expect.element(history).toBeVisible();
  await expect.element(page.getByText("探索需求 1：改进任务筛选。")).not.toBeInTheDocument();
  expectNoHorizontalOverflow();
  expectRunwayAlignedWithComposer();
  await capture("runway-diff-zh");
  await history.click();
  await expect.element(page.getByText("探索需求 1：改进任务筛选。")).toBeVisible();
  await history.click();
  await expect.element(page.getByText("探索需求 1：改进任务筛选。")).not.toBeInTheDocument();
  await runway.getByRole("button", { name: /任务卡/ }).click();
  await expect.element(page.getByText("筛选规则", { exact: false })).toBeVisible();
  await page.getByTestId("task-loop-mode").click();
  await vi.waitFor(() => expect(taskLoops.calls.mode).toHaveLength(1));
  expect(taskLoops.calls.mode[0]).toMatchObject({ runId: run.id, reviewMode: "manual" });
  await expect.element(page.getByTestId("task-loop-mode")).toHaveTextContent("每轮先停");
  await page.getByTestId("task-loop-mode").click();
  await vi.waitFor(() => expect(taskLoops.calls.mode).toHaveLength(2));
  expect(taskLoops.calls.mode[1]).toMatchObject({ runId: run.id, reviewMode: "auto" });
  await expect.element(page.getByTestId("task-loop-mode")).toHaveTextContent("自动修≤2轮");
  await runway.getByRole("button", { name: /暂停接管/ }).click();
  await vi.waitFor(() => expect(taskLoops.calls.pause).toHaveLength(1));
  await runway.getByRole("button", { name: /恢复/ }).click();
  await vi.waitFor(() => expect(taskLoops.calls.resume).toHaveLength(1));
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
    .getByTestId("task-loop-runway")
    .getByRole("button", { name: /关闭告警/ })
    .click();
  await vi.waitFor(() => expect(taskLoops.calls.cancel).toHaveLength(1));
  expect(taskLoops.calls.cancel[0]).toMatchObject({
    runId: run.id,
    expectedRevision: run.revision,
  });
  await expect.element(page.getByTestId("task-loop-runway")).not.toBeInTheDocument();
});

it("filters loop threads, shows static status colors and hides duplicate execution rows", async () => {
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
  const filters = page.getByTestId("task-loop-filters");
  await expect.element(filters).toBeVisible();
  await expect.element(page.getByText(execution.title)).not.toBeInTheDocument();
  for (const [thread, color] of [
    [amber, "amber"],
    [blue, "blue"],
    [violet, "violet"],
    [green, "green"],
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
    expect(
      marker
        ?.getAnimations()
        .some((animation) => animation.effect?.getTiming().iterations === Infinity),
    ).toBe(false);
  }
  await filters.getByRole("button", { name: /自动闭环/ }).click();
  await expect.element(page.getByText(plain.title, { exact: true })).not.toBeInTheDocument();
  const positions = [amber, blue, violet, green].map(
    (thread) =>
      page.getByText(thread.title, { exact: true }).first().element().getBoundingClientRect().top,
  );
  expect(positions).toEqual([...positions].sort((a, b) => a - b));
  await capture("sidebar-mobile-zh");
  await filters.getByRole("button", { name: /待拍板/ }).click();
  await expect.element(page.getByText(amber.title, { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText(blue.title, { exact: true })).not.toBeInTheDocument();
  await filters.getByRole("button", { name: "全部" }).click();
  await expect.element(page.getByText(plain.title, { exact: true })).toBeVisible();
});

it("stacks the challenge and card without horizontal overflow at 390×844", async () => {
  const thread = chineseThread("task-loop-mobile", "移动端任务");
  const run = taskLoopRun(thread.id);
  const { app } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [run],
    width: 390,
    height: 844,
    requireComposerVisible: false,
  });
  await using _app = app;
  const card = page.getByTestId("task-loop-card");
  await expect.element(card).toBeVisible();
  const question = page.getByText("需要保留已有筛选条件吗？").element().getBoundingClientRect();
  const cardBox = card.element().getBoundingClientRect();
  expect(question.top).toBeLessThan(cardBox.top);
  expectNoHorizontalOverflow();
  expectRunwayAlignedWithComposer();
  await expect.element(page.getByTestId("task-loop-challenge")).toBeVisible();
  await expect.element(page.getByTestId("task-loop-launch")).toBeVisible();
  card.getByRole("heading", { name: "干净任务卡" }).element().scrollIntoView({ block: "start" });
  await expect.element(card.getByRole("textbox", { name: "任务详情" })).toHaveValue(taskCard.goal);
  await capture("mobile-390-zh");
  await page.getByRole("button", { name: "展开输入框" }).click();
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  expectNoHorizontalOverflow();
});

it("offers both loop actions on the collapsed mobile composer", async () => {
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
  await expect.element(page.getByTestId("task-loop-challenge")).toBeEnabled();
  await expect.element(page.getByTestId("task-loop-launch")).toBeEnabled();
  expectNoHorizontalOverflow();
  await page.getByRole("button", { name: "微调闭环配方" }).click();
  await expect.element(page.getByRole("combobox", { name: "挑刺与审查搭档" })).toBeVisible();
  await page.getByRole("combobox", { name: "挑刺与审查搭档" }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await expect
    .element(page.getByRole("combobox", { name: "挑刺与审查搭档" }))
    .toHaveTextContent("@Astra");
  expect(document.querySelector('[data-chat-composer-mobile-collapsed="true"]')).not.toBeNull();
  await page.getByRole("button", { name: "微调闭环配方" }).click();
  await page.getByTestId("task-loop-challenge").click();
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
  await page.getByText("探索结论 4：先检查现有侧栏。").click();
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
