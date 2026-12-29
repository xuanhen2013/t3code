import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type OrchestrationV2ThreadLaunchInput,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ReviewDiffPreviewInput } from "@t3tools/contracts/review";
import type { ServerConfig, ServerProvider } from "@t3tools/contracts/server";
import type { TaskLoopChallengeInput, TaskLoopRun } from "@t3tools/contracts/taskLoop";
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
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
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
        const path = [
          "/workspace/execution",
          "/workspace/fallback-execution",
          "/workspace/plan-sync-execution",
        ].includes(input.cwd)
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
  extraProvider?: Pick<ServerProvider, "driver" | "instanceId" | "models">;
  isGit?: boolean;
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
  const draftState = useComposerDraftStore.getState();
  const rightPanelState = useRightPanelStore.getState();
  stack.defer(() => void useComposerDraftStore.setState(draftState, true));
  stack.defer(() => void useRightPanelStore.setState(rightPanelState, true));
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  const taskLoopV1 = options.taskLoopV1 !== false;
  const extra = options.extraProvider;
  stack.use(
    installFakeEnvironment(options.threads, {
      acceptCommands: true,
      taskLoopV1,
      providers: [
        CODEX_PROVIDER,
        CLAUDE_PROVIDER,
        ...(extra ? [{ ...CODEX_PROVIDER, ...extra }] : []),
      ],
      settings: {
        ...(extra
          ? { providerInstances: { [extra.instanceId]: { driver: extra.driver, enabled: true } } }
          : {}),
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
    installTaskLoops(
      options.runs,
      (threadId) =>
        threadLaunches.some(
          (input) => input.threadId === threadId && input.initialMessage === undefined,
        ),
      options.challengeResult,
      options.holdRefreshedChallengeFeed,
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
    "task-loop-control",
    "task-loop-challenge",
    "task-loop-plan-card",
    "task-loop-plan-panel",
    "task-loop-runway",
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

function expectCompactRunway(runway: Element) {
  expect(runway.querySelectorAll("ol li, [aria-current=step]")).toHaveLength(0);
  expect(runway.getBoundingClientRect().height).toBeLessThanOrEqual(64);
  expectWithinViewport(runway);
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

async function capture(name: string) {
  await page.screenshot({ path: `../../../../.t3/task-loop-ui/m1-5/${name}.png` });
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
  const review = page.getByRole("button", { name: "先挑刺", exact: true });
  await expect.element(review).toBeDisabled();
  await page.getByRole("button", { name: "调整任务设置" }).click();
  await page.getByRole("combobox", { name: "开发搭档" }).click();
  await page.getByRole("option", { name: "自动（使用当前会话模型）" }).click();
  await userEvent.keyboard("{Escape}");
  await typeDraft("改进侧栏任务筛选");
  await expect.element(review).toBeEnabled();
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
  await page.getByRole("button", { name: "调整任务设置" }).click();
  await page.getByRole("button", { name: "跳过方案，直接独立开工" }).click();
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
  await card.getByRole("button", { name: "存为 .md" }).click();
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
  const challenge = page.getByTestId("task-loop-challenge");
  await expect.element(challenge).toHaveTextContent("整理方案");
  await challenge.click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  const card = page.getByTestId("task-loop-plan-card");
  await expect.element(card).toBeVisible();
  await card.getByText("保留并组合已有筛选").click();
  await card.getByRole("button", { name: "编辑", exact: true }).click();
  const title = card.getByRole("textbox", { name: "标题" });
  const goal = card.getByRole("textbox", { name: "任务详情" });
  await userEvent.fill(title, "按任务状态筛选侧栏线程");
  const selected = `${taskCard.goal}\n保留已有的项目筛选条件。`;
  await expect.element(goal).toHaveValue(selected);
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
  await card.getByTestId("task-loop-confirm").click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  expect(taskLoops.calls.update[1]).toMatchObject({ expectedRevision: 3 });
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
  await card.getByRole("button", { name: "右侧展开" }).click();
  const panel = page.getByTestId("task-loop-plan-panel");
  await expect.element(panel).toBeVisible();
  await expect.element(card).toBeVisible();
  expect(panel.element().getBoundingClientRect().height).toBeGreaterThan(window.innerHeight * 0.65);
  await expect
    .element(card.getByRole("button", { name: "已在右侧展开" }))
    .toHaveAttribute("aria-expanded", "true");
  await expect.element(panel.getByText("独立分支", { exact: true })).toBeVisible();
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
  await expect.element(panel.getByRole("textbox", { name: "任务详情" })).toHaveValue(fromChat);
  await panel.getByRole("button", { name: "保存", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.update).toHaveLength(1));
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "从聊天修改");
  await expectTextContaining(panel.getByTestId("task-loop-markdown"), "从聊天修改");

  await panel.getByRole("button", { name: "编辑", exact: true }).click();
  const fromPanel = "## 方案\n\n从右侧修改，保持原有排序。";
  await userEvent.fill(panel.getByRole("textbox", { name: "任务详情" }), fromPanel);
  await expect.element(card.getByRole("textbox", { name: "任务详情" })).toHaveValue(fromPanel);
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
  await expect.element(page.getByTestId("task-loop-history")).toBeVisible();
  expectCompactRunway(page.getByTestId("task-loop-runway").element());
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
  await card.getByRole("button", { name: "右侧展开" }).click();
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
  await page.getByTestId("task-loop-challenge").click();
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
  await card.getByRole("button", { name: "右侧展开" }).click();
  const panel = page.getByTestId("task-loop-plan-panel");
  await expect.element(panel).toBeVisible();
  await panel.getByText("保留并组合已有筛选").click();
  const note = "保留上次选择，重启后也要恢复。";
  await userEvent.fill(panel.getByRole("textbox", { name: "一句话补充" }), note);
  await panel.getByRole("button", { name: "编辑", exact: true }).click();
  const edited = "## 调整后的方案\n\n保留尚未保存的筛选规则。";
  await userEvent.fill(panel.getByRole("textbox", { name: "任务详情" }), edited);
  await panel.getByRole("button", { name: "按最新对话更新" }).click();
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

it("offers only a plan for an empty requirement and keeps the send area clear", async () => {
  const thread = chineseThread("task-loop-empty-existing", "先核对历史需求");
  const { app, taskLoops, threadLaunches } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
  });
  await using _app = app;
  const control = page.getByTestId("task-loop-control");
  const challenge = control.getByRole("button", { name: "整理方案", exact: true });
  await expect.element(challenge).toBeEnabled();
  expect(challenge.element().textContent).toBe("整理方案");
  expect(document.querySelectorAll('[data-testid="task-loop-control"]')).toHaveLength(1);
  const right = document.querySelector('[data-chat-composer-actions="right"]')!;
  expect(right.querySelector('[data-testid^="task-loop-"]')).toBeNull();
  expect(control.element().getBoundingClientRect().right).toBeLessThanOrEqual(
    right.getBoundingClientRect().left,
  );
  await expect.element(page.getByTestId("task-loop-launch")).not.toBeInTheDocument();
  await challenge.hover();
  await expect.element(page.getByText("2 轮 · Alt+Shift+K", { exact: false })).toBeVisible();
  const menu = control.getByRole("button", { name: "调整任务设置" });
  await menu.click();
  await expect.element(page.getByRole("button", { name: "跳过方案，直接独立开工" })).toBeDisabled();
  await expect.element(page.getByText("在输入框写明需求后可直接开工")).toBeVisible();
  await menu.click();
  await challenge.click();
  await vi.waitFor(() => expect(taskLoops.calls.challenge).toHaveLength(1));
  expect(taskLoops.calls.challenge[0]?.input.sourceThreadId).toBe(thread.id);
  expect(taskLoops.calls.launch).toHaveLength(0);
  expect(threadLaunches).toHaveLength(0);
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
  await page.getByRole("button", { name: "调整任务设置" }).click();
  await expect.element(page.getByTestId("task-loop-launch")).toBeEnabled();
  const manage = page.getByRole("button", { name: "管理预设…" });
  await expect.element(manage).toBeVisible();
  const popup = manage.element().closest('[data-slot="popover-popup"]')!;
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
  await page.getByRole("button", { name: "调整任务设置" }).click();
  await page.getByRole("combobox", { name: "审查搭档" }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await page.getByRole("combobox", { name: "审查模式" }).click();
  await page.getByRole("option", { name: "每轮先停" }).click();
  await page.getByRole("switch", { name: "独立分支" }).click();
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
  await page.getByRole("button", { name: "调整任务设置" }).click();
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
  await page.getByRole("button", { name: "调整任务设置" }).click();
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
  await expect.element(page.getByTestId("task-loop-launch")).not.toBeInTheDocument();
  await page.getByRole("button", { name: "整理方案", exact: true }).click();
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
  await expect.element(page.getByText("已核对代码库，未见关键盲区")).toBeVisible();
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
  await page
    .getByTestId("task-loop-runway")
    .getByRole("button", { name: "方案", exact: true })
    .click();
  const panel = page.getByTestId("task-loop-plan-panel");
  for (const item of legacy.scope) {
    await vi.waitFor(() => expect(panel.element().textContent).toContain(item));
  }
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
    config: { ...taskLoopRun(source.id).config, useWorktree: true },
    branch: "task/sidebar-filters",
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
  expectCompactRunway(runway.element());
  for (const action of ["方案", "变更", "暂停", "查看执行"]) {
    await expect.element(runway.getByRole("button", { name: action, exact: true })).toBeVisible();
  }
  await expect.element(runway.getByText("独立分支", { exact: false })).toBeVisible();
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
  await expect.element(page.getByText(conversationQuestions[0]!)).not.toBeInTheDocument();
  expectNoHorizontalOverflow();
  await history.click();
  await expect.element(page.getByText(conversationQuestions[0]!)).toBeVisible();
  await history.click();
  await expect.element(page.getByText(conversationQuestions[0]!)).not.toBeInTheDocument();
  await runway.getByRole("button", { name: "方案", exact: true }).click();
  await expectTextContaining(page.getByTestId("task-loop-plan-panel"), "筛选规则");
  await runway.getByRole("button", { name: "变更", exact: true }).click();
  await expect.element(page.getByText("execution-only.ts", { exact: false }).first()).toBeVisible();
  await page.getByTestId("task-loop-mode").click();
  await vi.waitFor(() => expect(taskLoops.calls.mode).toHaveLength(1));
  expect(taskLoops.calls.mode[0]).toMatchObject({ runId: run.id, reviewMode: "manual" });
  await expect.element(page.getByTestId("task-loop-mode")).toHaveTextContent("每轮先停");
  await page.getByTestId("task-loop-mode").click();
  await vi.waitFor(() => expect(taskLoops.calls.mode).toHaveLength(2));
  expect(taskLoops.calls.mode[1]).toMatchObject({ runId: run.id, reviewMode: "auto" });
  await expect.element(page.getByTestId("task-loop-mode")).toHaveTextContent("自动修≤2轮");
  await runway.getByRole("button", { name: "暂停", exact: true }).click();
  await vi.waitFor(() => expect(taskLoops.calls.pause).toHaveLength(1));
  await expect.element(runway.getByRole("status")).toHaveTextContent("已暂停");
  await expect.element(runway.getByRole("button", { name: "调整搭档" })).not.toBeInTheDocument();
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

it("disables mode changes and pause while delivery is in progress", async () => {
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
  const runway = page.getByTestId("task-loop-runway");
  await expect.element(page.getByTestId("task-loop-mode")).toBeDisabled();
  await expect.element(runway.getByRole("button", { name: "暂停", exact: true })).toBeDisabled();
  expect(taskLoops.calls.mode).toHaveLength(0);
  expect(taskLoops.calls.pause).toHaveLength(0);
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
  const runway = page.getByTestId("task-loop-runway");
  await expect.element(runway.getByRole("status")).toHaveTextContent("请选择可用的模型。");
  await runway.getByRole("button", { name: "调整搭档" }).click();
  await page.getByRole("combobox", { name: "审查搭档" }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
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
  const runway = page.getByTestId("task-loop-runway");
  const status = runway.getByRole("status");
  await expect.element(status).toHaveTextContent("没有能在禁用工具时运行的审查模型，请更换预设。");
  expect(status.element().scrollWidth).toBeLessThanOrEqual(status.element().clientWidth + 1);
  expectWithinViewport(runway.getByRole("button", { name: "调整搭档" }).element());
  expectCompactRunway(runway.element());
  expectNoHorizontalOverflow();
});

it("links a failed setup to model presets without offering an invalid resume", async () => {
  const thread = chineseThread("task-loop-missing-preset", "搭档预设已删除");
  const { app, router } = await mount({
    path: `/${ENVIRONMENT_ID}/${thread.id}`,
    threads: [thread],
    runs: [taskLoopRun(thread.id, { phase: "failed", statusReason: { code: "preset_missing" } })],
  });
  await using _app = app;
  const runway = page.getByTestId("task-loop-runway");
  await expect.element(runway.getByRole("status")).toHaveTextContent("请选择仍然可用的模型预设。");
  await expect.element(runway.getByRole("button", { name: "恢复" })).not.toBeInTheDocument();
  await runway.getByRole("button", { name: "管理预设…" }).click();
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
    .getByTestId("task-loop-runway")
    .getByRole("button", { name: "关闭", exact: true })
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
  await filters.getByRole("button", { name: /待拍板/ }).click();
  await expect.element(page.getByText(amber.title, { exact: true }).first()).toBeVisible();
  await expect.element(page.getByText(blue.title, { exact: true })).not.toBeInTheDocument();
  await filters.getByRole("button", { name: "全部" }).click();
  await expect.element(page.getByText(plain.title, { exact: true })).toBeVisible();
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
  await card.getByRole("button", { name: "展开详情" }).click();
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
  await expect.element(card.getByRole("button", { name: "展开详情" })).toBeVisible();
  expectWithinViewport(card.getByRole("button", { name: "展开详情" }).element());
  expectWithinViewport(page.getByTestId("task-loop-control").element());
  expectNoHorizontalOverflow();
  await capture("mobile-390-zh");
  await card.getByText("保留并组合已有筛选").click();
  const launch = card.getByTestId("task-loop-confirm");
  launch.element().scrollIntoView({ block: "center", inline: "nearest" });
  await expect.element(launch).toBeVisible();
  expectWithinViewport(launch.element());
  await launch.click();
  await vi.waitFor(() => expect(taskLoops.calls.launch).toHaveLength(1));
  const runway = page.getByTestId("task-loop-runway");
  await expect.element(runway).toBeVisible();
  await expect.element(card).toBeVisible();
  await card.getByRole("button", { name: "展开全文" }).click();
  await expectTextContaining(card.getByTestId("task-loop-markdown"), "筛选规则");
  expectNoHorizontalOverflow();
  expectCompactRunway(runway.element());
  for (const action of ["方案", "变更", "暂停"]) {
    const button = runway.getByRole("button", { name: action, exact: true });
    await expect.element(button).toBeVisible();
    expectWithinViewport(button.element());
  }
  await page.getByRole("button", { name: "展开输入框" }).click();
  await expect.element(page.getByTestId("composer-editor")).toBeVisible();
  expectNoHorizontalOverflow();
});

it("keeps one split control below the full-width mobile prompt", async () => {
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
  await expect.element(page.getByTestId("task-loop-launch")).not.toBeInTheDocument();
  const prompt = page.getByRole("button", { name: "展开输入框" }).element().getBoundingClientRect();
  expect(prompt.width).toBeGreaterThan(300);
  expect(
    page.getByTestId("task-loop-control").element().getBoundingClientRect().top,
  ).toBeGreaterThanOrEqual(prompt.bottom);
  expectNoHorizontalOverflow();
  await page.getByRole("button", { name: "调整任务设置" }).click();
  await expect.element(page.getByTestId("task-loop-launch")).toBeDisabled();
  expectWithinViewport(page.getByTestId("task-loop-launch").element());
  await expect.element(page.getByRole("combobox", { name: "审查搭档" })).toBeVisible();
  await page.getByRole("combobox", { name: "审查搭档" }).click();
  await page.getByRole("option", { name: /@Astra/ }).click();
  await expect
    .element(page.getByRole("combobox", { name: "审查搭档" }))
    .toHaveTextContent("@Astra");
  expect(document.querySelector('[data-chat-composer-mobile-collapsed="true"]')).not.toBeNull();
  await page.getByRole("button", { name: "调整任务设置" }).click();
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
