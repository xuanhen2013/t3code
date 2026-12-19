import { RegistryContext, useAtomInitialValues } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  DEFAULT_SERVER_SETTINGS,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type AuthSessionState,
  type ServerConfig,
  type TeamRunHistory,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { environmentSummaries } from "../../../state/presentation";
import { serverEnvironment } from "../../../state/server";
import { environmentSession } from "../../../state/session";
import { environmentThreadDetails, environmentThreadShells } from "../../../state/threads";
import { vcsEnvironment } from "../../../state/vcs";
import { createdAt, parentThreadId, teamNode, teamRun, workerThreadId } from "../teamTestFixtures";
import TeamStudioPanel from "./TeamStudioPanel";

const researchThread = ThreadId.make("research-worker");
const reviewThread = ThreadId.make("review-worker");
const finishedAt = "2026-11-01T00:00:20.000Z";

function studioRun() {
  return teamRun({
    reqVersion: 2,
    status: "verifying",
    dag: {
      phases: [
        {
          id: "delivery",
          title: "Delivery",
          nodes: [
            {
              id: "research",
              title: "Research worker",
              kind: "agent",
              task: "Research the API",
              capability: "research",
              isolation: "worktree",
              dependsOn: [],
            },
            {
              id: "review",
              title: "Parallel reviewer",
              kind: "agent",
              task: "Review the existing code",
              capability: "reviewer",
              isolation: "worktree",
              dependsOn: [],
            },
            {
              id: "build",
              title: "Build worker",
              kind: "agent",
              task: "Implement the API",
              capability: "coder",
              isolation: "worktree",
              dependsOn: ["research"],
              sourceDependsOn: ["research"],
              reads: ["facts.api"],
            },
            { id: "verify", title: "Verify gate", kind: "gate", dependsOn: ["build"] },
          ],
        },
      ],
    },
    nodeStates: {
      research: teamNode({
        status: "succeeded",
        attempt: 1,
        childThreadId: researchThread,
        startedAt: createdAt,
        completedAt: "2026-11-01T00:00:12.000Z",
        output: {
          status: "success",
          basedOnReqVersion: 1,
          summary: "Research conclusion",
          facts: { api: "The API is stable" },
          artifacts: ["contract.md"],
        },
      }),
      review: teamNode({
        status: "succeeded",
        attempt: 1,
        childThreadId: reviewThread,
        startedAt: "2026-11-01T00:00:05.000Z",
        completedAt: "2026-11-01T00:00:10.000Z",
        output: { status: "success", basedOnReqVersion: 1, summary: "Review completed" },
      }),
      build: teamNode({
        status: "succeeded",
        attempt: 2,
        basedOnReqVersion: 2,
        childThreadId: workerThreadId,
        resolvedModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-code" },
        startedAt: "2026-11-01T00:00:16.000Z",
        completedAt: finishedAt,
        output: { status: "success", basedOnReqVersion: 2, summary: "Implementation completed" },
      }),
      verify: teamNode({ status: "running", attempt: 1, startedAt: finishedAt }),
    },
    ledger: {
      reqVersion: 2,
      goal: "Deliver the feature",
      constraints: { scope: "web only" },
      contracts: { endpoint: "stable" },
      facts: { api: "The API is stable" },
      stepArtifacts: { research: ["contract.md"] },
      amendments: [
        { reqVersion: 2, summary: "Include mobile", updatedAt: "2026-11-01T00:00:15.000Z" },
      ],
    },
  });
}

function studioHistory(): TeamRunHistory {
  return {
    teamId: "team-1",
    parentThreadId,
    attempts: [
      {
        attemptSeq: 1,
        nodeId: "review",
        attempt: 1,
        status: "succeeded",
        reqVersion: 1,
        childThreadId: reviewThread,
        resolvedModel: null,
        startedAt: "2026-11-01T00:00:05.000Z",
        completedAt: "2026-11-01T00:00:10.000Z",
        reason: null,
        reworkCount: 0,
      },
      {
        attemptSeq: 2,
        nodeId: "research",
        attempt: 1,
        status: "succeeded",
        reqVersion: 1,
        childThreadId: researchThread,
        resolvedModel: null,
        startedAt: createdAt,
        completedAt: "2026-11-01T00:00:12.000Z",
        reason: null,
        reworkCount: 0,
      },
      {
        attemptSeq: 3,
        nodeId: "build",
        attempt: 1,
        status: "failed",
        reqVersion: 1,
        childThreadId: ThreadId.make("build-attempt-1"),
        resolvedModel: null,
        startedAt: "2026-11-01T00:00:12.000Z",
        completedAt: "2026-11-01T00:00:15.000Z",
        reason: "Needs rework",
        reworkCount: 0,
      },
      {
        attemptSeq: 4,
        nodeId: "build",
        attempt: 2,
        status: "succeeded",
        reqVersion: 2,
        childThreadId: workerThreadId,
        resolvedModel: null,
        startedAt: "2026-11-01T00:00:16.000Z",
        completedAt: finishedAt,
        reason: null,
        reworkCount: 1,
      },
    ],
    events: [
      {
        seq: 1,
        at: "2026-11-01T00:00:15.000Z",
        kind: "spec_amended",
        nodeId: null,
        reqVersion: 2,
        summary: "Include mobile",
      },
    ],
  };
}

function fixture(name: string) {
  const environmentId = EnvironmentId.make(`studio-browser-${name}`);
  const registry = AtomRegistry.make();
  const auth = {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  } as const;
  const scopes = [
    AuthOrchestrationOperateScope,
    AuthOrchestrationReadScope,
    AuthSourceControlWriteScope,
    AuthTerminalOperateScope,
    AuthTerminalReadScope,
  ];
  const session: AuthSessionState = { authenticated: true, scopes, permissions: scopes, auth };
  const config: ServerConfig = {
    teamProtocolVersion: 1,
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
    providers: [],
    availableEditors: [],
    observability: {
      logsDirectoryPath: "/workspace/logs",
      localTracingEnabled: false,
      otlpTracesEnabled: false,
      otlpMetricsEnabled: false,
      otlpLogsEnabled: false,
    },
    settings: DEFAULT_SERVER_SETTINGS,
  };
  function Seeded({ children }: { children: ReactNode }) {
    useAtomInitialValues([
      Atom.initialValue(serverEnvironment.configValueAtom(environmentId), config),
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
      Atom.initialValue(environmentSummaries.connectedEnvironmentIdsAtom, [environmentId]),
      Atom.initialValue(serverEnvironment.team.indexAtom(environmentId), new Map()),
    ]);
    return children;
  }
  return {
    environmentId,
    registry,
    ui: (
      <RegistryContext.Provider value={registry}>
        <Seeded>
          <TeamStudioPanel
            environmentId={environmentId}
            coordinatorThreadId={parentThreadId}
            teamId="team-1"
          />
        </Seeded>
      </RegistryContext.Provider>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

function panelContainer() {
  const container = document.createElement("div");
  container.style.width = "1100px";
  container.style.height = "800px";
  return container;
}

describe("Team Studio", () => {
  it("releases live worker subscriptions when hidden and opens the worker checkout diff", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1280, 900);
    using test = fixture("worker-visibility");
    const live = studioRun();
    const run = {
      ...live,
      status: "running" as const,
      nodeStates: {
        ...live.nodeStates,
        build: teamNode({
          status: "running",
          attempt: 2,
          childThreadId: workerThreadId,
          startedAt: createdAt,
        }),
      },
    };
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.succeed({ activeRun: run, proposals: [], archivedRuns: [] }));
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(Effect.succeed(studioHistory()));
    const originalWorkspace = environmentThreadShells.threadWorkspaceAtom;
    const workerWorkspace = Atom.make({
      projectId: run.projectId,
      worktreePath: "/workspace/worker",
    });
    const parentWorkspace = Atom.make({
      projectId: run.projectId,
      worktreePath: "/workspace/parent",
    });
    using workspace = vi
      .spyOn(environmentThreadShells, "threadWorkspaceAtom")
      .mockImplementation((ref) =>
        ref.environmentId === test.environmentId && ref.threadId === workerThreadId
          ? workerWorkspace
          : ref.environmentId === test.environmentId && ref.threadId === parentThreadId
            ? parentWorkspace
            : originalWorkspace(ref),
      );
    using status = vi.spyOn(vcsEnvironment, "status");
    using hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
    const activity = environmentThreadDetails.quietVisibleTurnItemsAtom(
      scopeThreadRef(test.environmentId, workerThreadId),
    );
    const container = panelContainer();
    container.style.width = "360px";
    container.style.height = "600px";
    await using screen = await render(test.ui, { container });
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-team-node="build"]')).not.toBeNull(),
    );
    const workerCard = screen.container.querySelector('[data-team-node="build"]')!;
    workerCard.scrollIntoView({ block: "nearest" });
    await vi.waitFor(() => expect(test.registry.getNodes().has(activity)).toBe(true));
    expect(test.registry.get(workerWorkspace)?.worktreePath).toBe("/workspace/worker");

    const scroller = screen.container.querySelector<HTMLElement>(
      'section[aria-label="Team Studio"] > div.overflow-y-auto',
    )!;
    scroller.scrollTo({ top: 0 });
    await vi.waitFor(() => expect(test.registry.getNodes().has(activity)).toBe(false));
    workerCard.scrollIntoView({ block: "nearest" });
    await vi.waitFor(() => expect(test.registry.getNodes().has(activity)).toBe(true));

    hidden.mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(test.registry.getNodes().has(activity)).toBe(false));
    hidden.mockReturnValue(false);
    document.dispatchEvent(new Event("visibilitychange"));
    await vi.waitFor(() => expect(test.registry.getNodes().has(activity)).toBe(true));

    await page.elementLocator(workerCard).click();
    const callsBeforeDiff = status.mock.calls.length;
    await screen.getByRole("button", { name: "View changes" }).click();
    await vi.waitFor(() =>
      expect(
        status.mock.calls
          .slice(callsBeforeDiff)
          .some(
            ([target]) =>
              target.environmentId === test.environmentId &&
              target.input.cwd === "/workspace/worker" &&
              target.input.includeRemote === undefined,
          ),
      ).toBe(true),
    );
    expect(
      status.mock.calls
        .slice(callsBeforeDiff)
        .some(([target]) => target.input.cwd === "/workspace/parent"),
    ).toBe(false);
    await expect.element(screen.getByRole("button", { name: "Back to details" })).toBeVisible();
    const drawer = screen.container.querySelector<HTMLElement>('aside[aria-label="Node details"]')!;
    const diffHost = drawer.children[1] as HTMLElement | undefined;
    expect(diffHost?.getBoundingClientRect().height ?? 0).toBeGreaterThanOrEqual(160);
    expect(get).toHaveBeenCalled();
    expect(history).toHaveBeenCalled();
    expect(workspace).toHaveBeenCalled();
  });

  it("derives isolated worktree status from capability profiles and non-git fallbacks", async () => {
    using test = fixture("isolation-truth");
    const base = studioRun();
    const run = {
      ...base,
      status: "running" as const,
      dag: {
        phases: [
          {
            id: "phase-1",
            title: "Build",
            nodes: [
              {
                kind: "agent" as const,
                id: "upgraded",
                title: "Capability-upgraded coder",
                capability: "coder",
                task: "Implement feature",
                isolation: "shared" as const,
                dependsOn: [],
              },
            ],
          },
        ],
      },
      nodeStates: {
        upgraded: teamNode({
          status: "running",
          attempt: 1,
          childThreadId: workerThreadId,
          startedAt: createdAt,
        }),
      },
    };
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.succeed({ activeRun: run, proposals: [], archivedRuns: [] }));
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(
        Effect.succeed({ teamId: run.teamId, parentThreadId, attempts: [], events: [] }),
      );
    const originalWorkspace = environmentThreadShells.threadWorkspaceAtom;
    const workerWorkspace = Atom.make({
      projectId: run.projectId,
      worktreePath: "/workspace/worker-upgraded",
    });
    const parentWorkspace = Atom.make({
      projectId: run.projectId,
      worktreePath: "/workspace/parent",
    });
    using workspace = vi
      .spyOn(environmentThreadShells, "threadWorkspaceAtom")
      .mockImplementation((ref) =>
        ref.environmentId === test.environmentId && ref.threadId === workerThreadId
          ? workerWorkspace
          : ref.environmentId === test.environmentId && ref.threadId === parentThreadId
            ? parentWorkspace
            : originalWorkspace(ref),
      );
    await using screen = await render(test.ui, { container: panelContainer() });
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-team-node="upgraded"]')).not.toBeNull(),
    );
    const card = screen.container.querySelector('[data-team-node="upgraded"]')!;
    expect(card.textContent).toContain("Isolated worktree");
    await page.elementLocator(card).click();
    await expect.element(screen.getByRole("button", { name: "View changes" })).toBeVisible();
    expect(get).toHaveBeenCalled();
    expect(history).toHaveBeenCalled();
    expect(workspace).toHaveBeenCalled();

    // Non-git fallback: declared worktree with no integration and shared checkout shows Shared workspace
    using nonGit = fixture("non-git-fallback");
    const nonGitRun = {
      ...base,
      status: "running" as const,
      integration: null,
      dag: {
        phases: [
          {
            id: "phase-1",
            title: "Build",
            nodes: [
              {
                kind: "agent" as const,
                id: "fallback",
                title: "Non-git worktree node",
                capability: "coder",
                task: "Implement feature",
                isolation: "worktree" as const,
                dependsOn: [],
              },
            ],
          },
        ],
      },
      nodeStates: {
        fallback: teamNode({ status: "running", attempt: 1, startedAt: createdAt }),
      },
    };
    get.mockReturnValue(Effect.succeed({ activeRun: nonGitRun, proposals: [], archivedRuns: [] }));
    await using nonGitScreen = await render(nonGit.ui, { container: panelContainer() });
    await vi.waitFor(() =>
      expect(nonGitScreen.container.querySelector('[data-team-node="fallback"]')).not.toBeNull(),
    );
    expect(
      nonGitScreen.container.querySelector('[data-team-node="fallback"]')!.textContent,
    ).toContain("Shared workspace");
  });

  it("links the selected worker across Stage, Graph, and Timeline", async () => {
    using test = fixture("lenses");
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.succeed({ activeRun: studioRun(), proposals: [], archivedRuns: [] }));
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(Effect.succeed(studioHistory()));
    await using screen = await render(test.ui, { container: panelContainer() });
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-team-node="build"]')).not.toBeNull(),
    );
    await page.elementLocator(screen.container.querySelector('[data-team-node="build"]')!).click();
    await expect.element(screen.getByText("Implementation completed")).toBeVisible();

    await screen.getByRole("button", { name: "Graph", exact: true }).click();
    await vi.waitFor(() => {
      expect(screen.container.querySelectorAll(".react-flow__node").length).toBe(4);
      expect(screen.container.querySelectorAll(".react-flow__edge").length).toBeGreaterThan(0);
    });
    await page
      .elementLocator(screen.container.querySelector('[data-team-node="research"]')!)
      .click();
    await screen.getByRole("button", { name: "Stage", exact: true }).click();
    await expect.element(screen.getByText("Research conclusion")).toBeVisible();

    await screen.getByRole("button", { name: "Timeline", exact: true }).click();
    await vi.waitFor(() =>
      expect(
        screen.container.querySelector(
          '[data-team-node="build"][data-attempt="2"], [data-team-node="build"] [data-attempt="2"]',
        ),
      ).not.toBeNull(),
    );
    const buildAttempt = screen.container.querySelector(
      '[data-team-node="build"][data-attempt="2"], [data-team-node="build"] [data-attempt="2"]',
    )!;
    await page.elementLocator(buildAttempt).click();
    await screen.getByRole("button", { name: "Stage", exact: true }).click();
    await expect.element(screen.getByText("Implementation completed")).toBeVisible();
    expect(get).toHaveBeenCalled();
    expect(history).toHaveBeenCalled();
  });

  it("highlights both the producer and declared reader when inspecting shared memory", async () => {
    using test = fixture("memory");
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.succeed({ activeRun: studioRun(), proposals: [], archivedRuns: [] }));
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(Effect.succeed(studioHistory()));
    await using screen = await render(test.ui, { container: panelContainer() });
    await screen.getByRole("button", { name: "Shared memory" }).click();
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-memory-key="facts.api"]')).not.toBeNull(),
    );
    const chip = page.elementLocator(
      screen.container.querySelector('[data-memory-key="facts.api"]')!,
    );
    await userEvent.hover(chip);
    await vi.waitFor(() => {
      expect(
        screen.container
          .querySelector('[data-team-node="research"]')
          ?.getAttribute("data-memory-link"),
      ).toBe("producer");
      expect(
        screen.container
          .querySelector('[data-team-node="build"]')
          ?.getAttribute("data-memory-link"),
      ).toBe("reader");
    });
    await userEvent.unhover(chip);
    await userEvent.hover(
      page.elementLocator(screen.container.querySelector('[data-team-node="build"]')!),
    );
    await expect.element(chip).toHaveAttribute("data-highlighted", "true");
    for (const lens of ["Graph", "Timeline", "Stage"]) {
      await screen.getByRole("button", { name: lens, exact: true }).click();
      await expect
        .element(screen.getByRole("button", { name: "Shared memory" }))
        .toHaveAttribute("aria-expanded", "true");
      await expect.element(chip).toBeVisible();
    }
    expect(get).toHaveBeenCalled();
    expect(history).toHaveBeenCalled();
  });

  it.each([
    { gateStatus: "failed" as const, select: false },
    { gateStatus: "succeeded" as const, select: true },
  ])(
    "routes rework on a narrow graph when the gate is $gateStatus",
    async ({ gateStatus, select }) => {
      const viewport = { width: window.innerWidth, height: window.innerHeight };
      await using _viewport = {
        [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
      };
      await page.viewport(360, 900);
      using test = fixture(`graph-${gateStatus}`);
      const live = studioRun();
      const run = {
        ...live,
        status: gateStatus === "failed" ? ("paused" as const) : ("completed" as const),
        dag: {
          phases: live.dag.phases.map((phase) => ({
            ...phase,
            nodes: phase.nodes.map((node) =>
              node.kind === "gate"
                ? { ...node, onFailure: { rework: ["build"], maxReworks: 2 } }
                : node,
            ),
          })),
        },
        nodeStates: {
          ...live.nodeStates,
          verify: teamNode({ status: gateStatus, attempt: 1, startedAt: finishedAt }),
        },
      };
      using get = vi
        .spyOn(serverEnvironment.team.get, "run")
        .mockReturnValue(Effect.succeed({ activeRun: run, proposals: [], archivedRuns: [] }));
      using history = vi
        .spyOn(serverEnvironment.team.history, "run")
        .mockReturnValue(Effect.succeed(studioHistory()));
      const container = panelContainer();
      container.style.width = "360px";
      await using screen = await render(test.ui, { container });
      await screen.getByRole("button", { name: "Graph", exact: true }).click();
      const node = (id: string) =>
        screen.container.querySelector(`.react-flow__node[data-id="${id}"]`);
      const edge = (id: string) =>
        screen.container.querySelector<SVGPathElement>(
          `.react-flow__edge[data-id="${id}"] .react-flow__edge-path`,
        );
      const rework = () => edge("verify:build:rework");
      const forward = () => edge("build:verify:dependency");
      const topToBottom = () => {
        expect(node("research")).not.toBeNull();
        expect(node("build")).not.toBeNull();
        expect(node("verify")).not.toBeNull();
        expect(node("build")!.getBoundingClientRect().top).toBeGreaterThan(
          node("research")!.getBoundingClientRect().top,
        );
        expect(node("verify")!.getBoundingClientRect().top).toBeGreaterThan(
          node("build")!.getBoundingClientRect().top,
        );
      };
      await expect
        .element(screen.getByRole("button", { name: "Top to bottom" }))
        .toHaveAttribute("aria-pressed", "true");
      await vi.waitFor(topToBottom);
      if (select) {
        expect(rework()).toBeNull();
        await page
          .elementLocator(node("build")!.querySelector('[data-team-node="build"]')!)
          .click();
      }
      const checkRework = () => {
        expect(rework()).not.toBeNull();
        expect(forward()).not.toBeNull();
        expect(rework()!.getAttribute("d")).not.toBe(forward()!.getAttribute("d"));
        const returnMidpoint = rework()!.getPointAtLength(rework()!.getTotalLength() / 2);
        const forwardMidpoint = forward()!.getPointAtLength(forward()!.getTotalLength() / 2);
        expect(
          Math.hypot(returnMidpoint.x - forwardMidpoint.x, returnMidpoint.y - forwardMidpoint.y),
        ).toBeGreaterThan(10);
        expect(getComputedStyle(rework()!).strokeDasharray).not.toBe("none");
        const legend = screen.getByText("Rework", { exact: true }).element().querySelector("span")!;
        expect(getComputedStyle(rework()!).stroke).toBe(getComputedStyle(legend).borderTopColor);
      };
      await vi.waitFor(checkRework);
      await screen.getByRole("button", { name: "Left to right" }).click();
      await expect
        .element(screen.getByRole("button", { name: "Left to right" }))
        .toHaveAttribute("aria-pressed", "true");
      await vi.waitFor(() => {
        expect(node("build")!.getBoundingClientRect().left).toBeGreaterThan(
          node("research")!.getBoundingClientRect().left,
        );
        expect(node("verify")!.getBoundingClientRect().left).toBeGreaterThan(
          node("build")!.getBoundingClientRect().left,
        );
        checkRework();
      });
      await screen.getByRole("button", { name: "Top to bottom" }).click();
      await vi.waitFor(() => {
        topToBottom();
        checkRework();
      });
      if (select) {
        await screen.getByRole("button", { name: "Close details" }).click();
        await vi.waitFor(() => expect(rework()).toBeNull());
      }
      expect(get).toHaveBeenCalled();
      expect(history).toHaveBeenCalled();
    },
  );

  it("renders graph edges with a causal inspector and preserves overlapping attempts on the timeline", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    using test = fixture("history");
    const live = studioRun();
    const completedAt = "2026-11-01T00:00:22.000Z";
    const run = {
      ...live,
      status: "completed" as const,
      completedAt,
      dag: {
        phases: live.dag.phases.map((phase) => ({
          ...phase,
          nodes: phase.nodes.map((node) =>
            node.id === "build" ? { ...node, dependsOn: ["research", "review"] } : node,
          ),
        })),
      },
      nodeStates: {
        ...live.nodeStates,
        verify: teamNode({ status: "succeeded", attempt: 1, startedAt: finishedAt, completedAt }),
      },
    };
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.succeed({ activeRun: run, proposals: [], archivedRuns: [] }));
    const records = studioHistory();
    using history = vi.spyOn(serverEnvironment.team.history, "run").mockReturnValue(
      Effect.succeed({
        ...records,
        attempts: records.attempts.map((attempt) =>
          attempt.nodeId === "research"
            ? { ...attempt, diffStats: { filesChanged: 2, additions: 12, deletions: 3 } }
            : attempt,
        ),
        events: [
          ...records.events,
          {
            seq: 2,
            at: "2026-11-01T00:00:21.000Z",
            kind: "gate_finished",
            nodeId: "verify",
            reqVersion: 2,
            summary: "succeeded",
          },
          {
            seq: 3,
            at: completedAt,
            kind: "publish_outcome",
            nodeId: null,
            reqVersion: 2,
            summary: "patch_kept",
          },
        ],
      }),
    );
    const container = panelContainer();
    await using screen = await render(test.ui, { container });
    await screen.getByRole("button", { name: "Graph", exact: true }).click();
    await vi.waitFor(() =>
      expect(screen.container.querySelector(".react-flow__edge-interaction")).not.toBeNull(),
    );
    await page
      .elementLocator(screen.container.querySelector(".react-flow__edge-interaction")!)
      .click();
    await expect.element(screen.getByText(/declared reads.*facts\.api/i)).toBeVisible();

    await page.viewport(360, 900);
    container.style.width = "360px";
    await screen.getByRole("button", { name: "Timeline", exact: true }).click();
    const bar = (node: string, attempt: number) =>
      screen.container.querySelector(
        `[data-team-node="${node}"][data-attempt="${attempt}"], [data-team-node="${node}"] [data-attempt="${attempt}"]`,
      );
    await vi.waitFor(() => {
      expect(bar("research", 1)).not.toBeNull();
      expect(bar("review", 1)).not.toBeNull();
      expect(bar("build", 1)).not.toBeNull();
      expect(bar("build", 2)).not.toBeNull();
    });
    const research = bar("research", 1)!.getBoundingClientRect();
    const review = bar("review", 1)!.getBoundingClientRect();
    const firstBuild = bar("build", 1)!.getBoundingClientRect();
    const secondBuild = bar("build", 2)!.getBoundingClientRect();
    expect(research.width).toBeGreaterThan(0);
    expect(firstBuild.width).toBeGreaterThan(0);
    expect(research.left).toBeLessThan(review.left);
    expect(research.right).toBeGreaterThan(review.left);
    expect(secondBuild.left).toBeGreaterThan(firstBuild.left);
    await expect.element(screen.getByText("Include mobile", { exact: false })).toBeVisible();
    await expect.element(screen.getByText("Patch kept", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("Succeeded", { exact: true })).toBeVisible();
    expect(screen.container.textContent).not.toContain("patch_kept");
    const researchBar = page.elementLocator(bar("research", 1)!);
    await expect.element(researchBar.getByText("+12", { exact: true })).toBeVisible();
    await expect.element(researchBar.getByText("−3", { exact: true })).toBeVisible();
    for (const value of ["+12", "−3"]) {
      const bounds = researchBar
        .getByText(value, { exact: true })
        .element()
        .getBoundingClientRect();
      expect(bounds.left).toBeGreaterThanOrEqual(research.left);
      expect(bounds.right).toBeLessThanOrEqual(research.right);
    }
    const label = () => bar("research", 1)!.parentElement!.parentElement!.firstElementChild!;
    const narrowLabelWidth = label().getBoundingClientRect().width;

    await page.viewport(520, 900);
    container.style.width = "520px";
    await vi.waitFor(() => {
      expect(label().getBoundingClientRect().width).toBeGreaterThan(narrowLabelWidth);
      expect(bar("research", 1)!.getBoundingClientRect().width).toBeGreaterThan(research.width);
      expect(bar("research", 1)!.getBoundingClientRect().right).toBeGreaterThan(
        bar("review", 1)!.getBoundingClientRect().left,
      );
      expect(bar("build", 2)!.getBoundingClientRect().left).toBeGreaterThan(
        bar("build", 1)!.getBoundingClientRect().left,
      );
    });
    await page.viewport(360, 900);
    container.style.width = "360px";
    await page.elementLocator(bar("build", 1)!).click();
    const details = screen.getByRole("complementary", { name: "Node details" });
    await expect.element(details.getByText("Attempt 1 · V1")).toBeVisible();
    await expect.element(details.getByText("Failed", { exact: true })).toBeVisible();
    await expect.element(details.getByText("Needs rework")).toBeVisible();
    expect(details.element().textContent).not.toContain("Implementation completed");
    expect(get).toHaveBeenCalled();
    expect(history).toHaveBeenCalled();
  });
});
