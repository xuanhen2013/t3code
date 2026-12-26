import "~/index.css";

import { EnvironmentId, NodeId, RunId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { deriveThreadSubagentsOverview } from "@t3tools/client-runtime/state/thread-subagents";
import * as DateTime from "effect/DateTime";
import { expect, it, vi } from "vite-plus/test";
import { userEvent } from "vite-plus/test/browser";

import { render } from "../../../test/render";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { makeThreadFixture, makeThreadProjectionFixture } from "../../test-fixtures";
import { SubagentBoard } from "./SubagentBoard";

const threadRef = {
  environmentId: EnvironmentId.make("environment"),
  threadId: ThreadId.make("thread-test"),
};

function fixture(canOperate = true) {
  const agents = ["a", "b"].map((id, index): OrchestrationV2Subagent => ({
    id: NodeId.make(`agent-${id}`),
    threadId: threadRef.threadId,
    runId: RunId.make("parallel-run"),
    parentNodeId: NodeId.make("parent"),
    origin: "app_owned",
    createdBy: "agent",
    driver: ProviderDriverKind.make("codex"),
    providerInstanceId: ProviderInstanceId.make("codex"),
    providerThreadId: null,
    childThreadId: ThreadId.make(`child-${id}`),
    nativeTaskRef: null,
    prompt: `Investigate ${id}`,
    title: `Agent ${id.toUpperCase()}`,
    model: "gpt-5.4",
    presetAlias: id === "a" ? "Astra" : "Carbon",
    isolation: id === "a" ? "worktree" : "shared",
    status: "completed",
    result: `Finding ${id.toUpperCase()}`,
    startedAt: DateTime.makeUnsafe(`2026-06-20T00:00:0${index}.000Z`),
    completedAt: DateTime.makeUnsafe("2026-06-20T00:00:10.000Z"),
    updatedAt: DateTime.makeUnsafe("2026-06-20T00:00:10.000Z"),
  }));
  const shells = agents.map(
    (agent) =>
      makeThreadFixture({
        id: agent.childThreadId!,
        title: agent.title!,
        branch: agent.isolation === "worktree" ? "feature/native-collaboration" : null,
        worktreePath: agent.isolation === "worktree" ? "/workspace/agent-a" : null,
        lineage: {
          rootThreadId: threadRef.threadId,
          parentThreadId: threadRef.threadId,
          relationshipToParent: "subagent",
        },
      }).source,
  );
  const projection = { ...makeThreadProjectionFixture(), subagents: agents };
  const rows = deriveThreadSubagentsOverview({
    currentThreadId: threadRef.threadId,
    projection,
    shells,
    childShellsComplete: true,
  }).rows;
  const onAppend = vi.fn(async (_agent: OrchestrationV2Subagent, _text: string) => true);
  const loadDetail = vi.fn(async (agent: OrchestrationV2Subagent) => `Full conclusion ${agent.id}`);
  const props = {
    threadRef,
    agents,
    rows,
    canOperate,
    onOpen: vi.fn(),
    onStop: vi.fn(),
    onDiff: vi.fn(),
    onAppend: canOperate ? onAppend : null,
    loadDetail,
  };
  return { agents, props, onAppend, loadDetail };
}

it("groups parallel agents, shows the worktree branch, and adds a finding to notes", async () => {
  const board = fixture();
  await using screen = await render(<SubagentBoard {...board.props} />);
  await expect.element(screen.getByText(/parallel.*2/i)).toBeVisible();
  await expect.element(screen.getByText("Agent A", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Agent B", { exact: true })).toBeVisible();
  expect(screen.container.textContent).toContain("feature/native-collaboration");
  await expect.element(screen.getByText("@Astra", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("@Carbon", { exact: true })).toBeVisible();
  await screen
    .getByRole("button", { name: /add to notes/i })
    .first()
    .click();
  await vi.waitFor(() => expect(board.onAppend).toHaveBeenCalledTimes(1));
  expect(board.onAppend.mock.calls[0]?.[0]).toMatchObject({
    id: board.agents[0]?.id,
    childThreadId: ThreadId.make("child-a"),
    presetAlias: "Astra",
    isolation: "worktree",
  });
  expect(board.onAppend.mock.calls[0]?.[1]).toContain("Finding A");
});

it("loads a full conclusion only when its card is expanded", async () => {
  const board = fixture();
  await using screen = await render(<SubagentBoard {...board.props} />);
  expect(board.loadDetail).not.toHaveBeenCalled();
  await screen
    .getByRole("button", { name: /expand full text/i })
    .first()
    .click();
  await expect.element(screen.getByText("Full conclusion agent-a")).toBeVisible();
  expect(board.loadDetail).toHaveBeenCalledTimes(1);
  expect(board.loadDetail.mock.calls[0]?.[0].id).toBe(board.agents[0]?.id);
});

it("loads an omitted result before adding the complete finding to notes", async () => {
  const board = fixture();
  const agent = { ...board.agents[0]!, result: "Finding A…", resultOmitted: true as const };
  await using screen = await render(
    <SubagentBoard {...board.props} agents={[agent, board.agents[1]!]} />,
  );
  expect(board.loadDetail).not.toHaveBeenCalled();
  await screen
    .getByRole("button", { name: /add to notes/i })
    .first()
    .click();
  await vi.waitFor(() => expect(board.onAppend).toHaveBeenCalledTimes(1));
  expect(board.loadDetail).toHaveBeenCalledExactlyOnceWith(agent);
  expect(board.onAppend).toHaveBeenCalledExactlyOnceWith(agent, "Full conclusion agent-a");
});

it("switches one comparison card at a time in a narrow panel and offers maximization", async () => {
  const board = fixture();
  useRightPanelStore.setState(useRightPanelStore.getInitialState());
  useRightPanelStore.getState().open(threadRef, "subagents");
  using _reset = {
    [Symbol.dispose]: () => useRightPanelStore.setState(useRightPanelStore.getInitialState()),
  };
  await using screen = await render(
    <div style={{ width: 390 }}>
      <SubagentBoard {...board.props} />
    </div>,
  );
  await screen.getByRole("button", { name: /^Compare$/i }).click();
  await expect.element(screen.getByText("Agent A", { exact: true })).toBeVisible();
  await expect.element(screen.getByText("Agent B", { exact: true })).not.toBeVisible();
  await screen.getByRole("button", { name: "@Carbon", exact: true }).click();
  await expect.element(screen.getByText("Agent A", { exact: true })).not.toBeVisible();
  await expect.element(screen.getByText("Agent B", { exact: true })).toBeVisible();
  await userEvent.keyboard("{ArrowLeft}");
  await expect.element(screen.getByText("Agent A", { exact: true })).toBeVisible();
  await screen.getByRole("button", { name: /show side by side/i }).click();
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef).maximized,
  ).toBe(true);
});

it("shows both comparison cards side by side in a wide panel", async () => {
  const board = fixture();
  await using screen = await render(
    <div style={{ width: 720 }}>
      <SubagentBoard {...board.props} />
    </div>,
  );
  await screen.getByRole("button", { name: /^Compare$/i }).click();
  const first = screen.getByText("Agent A", { exact: true });
  const second = screen.getByText("Agent B", { exact: true });
  await expect.element(first).toBeVisible();
  await expect.element(second).toBeVisible();
  const a = first.element().closest("article")!.getBoundingClientRect();
  const b = second.element().closest("article")!.getBoundingClientRect();
  expect(Math.abs(a.top - b.top)).toBeLessThan(2);
  expect(a.right).toBeLessThanOrEqual(b.left);
});

it("leaves browsing and expansion available but hides writes in read-only mode", async () => {
  const board = fixture(false);
  await using screen = await render(<SubagentBoard {...board.props} />);
  await expect.element(screen.getByText("Agent A", { exact: true })).toBeVisible();
  expect(screen.getByRole("button", { name: /add to notes|follow up|stop/i }).all()).toHaveLength(
    0,
  );
  await screen.getByRole("button", { name: /^Compare$/i }).click();
  await screen.getByRole("button", { name: /^Diff$/i }).click();
  expect(board.props.onDiff).toHaveBeenCalledWith(ThreadId.make("child-a"));
  await screen
    .getByRole("button", { name: /expand full text/i })
    .first()
    .click();
  await expect.element(screen.getByText("Full conclusion agent-a")).toBeVisible();
});

it("offers Stop for a running agent only to an operator", async () => {
  const board = fixture(false);
  const running = { ...board.agents[0]!, status: "running" as const, completedAt: null };
  const rows = board.props.rows.map((row) =>
    row.childThreadId !== running.childThreadId
      ? row
      : {
          ...row,
          subagent: running,
          rawSubagent: running,
          status: "running" as const,
          active: true,
          stopTarget: { kind: "thread" as const, input: { threadId: running.childThreadId! } },
        },
  );
  const props = { ...board.props, agents: [running, board.agents[1]!], rows };
  await using screen = await render(<SubagentBoard {...props} />);
  expect(screen.getByRole("button", { name: /^Stop$/i }).all()).toHaveLength(0);
  await screen.rerender(<SubagentBoard {...props} canOperate />);
  await expect.element(screen.getByRole("button", { name: /^Stop$/i })).toBeVisible();
});
