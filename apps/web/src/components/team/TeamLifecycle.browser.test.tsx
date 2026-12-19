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
  RuntimeRequestId,
  ThreadId,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type OrchestrationV2PendingBackgroundTask,
  type ServerConfig,
  type TeamCommand,
  type TeamPendingAction,
  type TeamSnapshot,
} from "@t3tools/contracts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { useMessages } from "gt-react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import { environmentSummaries } from "../../state/presentation";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { ThreadNow } from "../chat/ThreadNow";
import { teamAttentionNowItem, teamNowItem } from "./TeamNowBar";
import { TeamProposalCard } from "./TeamProposalCard";
import type { TeamControls } from "./teamControls";
import TeamStudioPanel from "./studio/TeamStudioPanel";
import { TeamRunSummaryCard } from "./TeamRunSummaryCard";
import { nonTeamTasks, resolveTeamAttention, useTeamLifecycle } from "./useTeamLifecycle";
import {
  createdAt,
  parentThreadId,
  teamNode,
  teamProposal,
  teamRun,
  teamSummary,
  workerThreadId,
} from "./teamTestFixtures";

const fullScopes = [
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  AuthSourceControlWriteScope,
];

function fixture(
  name: string,
  scopes: readonly AuthEnvironmentScope[] = fullScopes,
  pendingIndex = false,
  activeRun?: TeamSnapshot,
) {
  const environmentId = EnvironmentId.make(`team-ui-${name}`);
  const registry = AtomRegistry.make();
  const teamAtom = serverEnvironment.team.threadAtom(scopeThreadRef(environmentId, parentThreadId));
  let currentRun = activeRun;
  const auth = {
    policy: "remote-reachable",
    bootstrapMethods: ["one-time-token"],
    sessionMethods: ["bearer-access-token"],
    sessionCookieName: "t3_session",
  } as const;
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
  const session: AuthSessionState = { authenticated: true, scopes, permissions: scopes, auth };
  function Seeded({ children }: { children: ReactNode }) {
    useAtomInitialValues([
      Atom.initialValue(serverEnvironment.configValueAtom(environmentId), config),
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
      Atom.initialValue(environmentSummaries.connectedEnvironmentIdsAtom, [environmentId]),
      Atom.initialValue(
        serverEnvironment.team.indexAtom(environmentId),
        pendingIndex
          ? undefined
          : new Map(
              currentRun
                ? [
                    [
                      parentThreadId,
                      {
                        parentThreadId,
                        activeTeamId: currentRun.teamId,
                        hasPendingProposal: false,
                        proposalAnchors: [],
                        summaryAnchors: [],
                      },
                    ],
                  ]
                : [],
            ),
      ),
      ...(currentRun
        ? [
            Atom.initialValue(
              teamAtom,
              AsyncResult.success({ activeRun: currentRun, proposals: [], archivedRuns: [] }),
            ),
          ]
        : []),
    ]);
    return children;
  }
  const wrap = (children: ReactNode) => (
    <RegistryContext.Provider value={registry}>
      <Seeded>{children}</Seeded>
    </RegistryContext.Provider>
  );
  return {
    environmentId,
    registry,
    wrap,
    updateRun(run: TeamSnapshot) {
      currentRun = run;
      registry
        .getNodes()
        .get(teamAtom)
        ?.setInitialValue(AsyncResult.success({ activeRun: run, proposals: [], archivedRuns: [] }));
    },
    [Symbol.dispose]: () => registry.dispose(),
  };
}

function controls(
  environmentId: EnvironmentId,
  run: TeamSnapshot,
): TeamControls & {
  onCommand: ReturnType<typeof vi.fn<(command: TeamCommand) => void>>;
  onOpenWorker: ReturnType<typeof vi.fn<(id: ThreadId) => void>>;
} {
  return { environmentId, run, canOperate: true, onCommand: vi.fn(), onOpenWorker: vi.fn() };
}

function TeamNow({
  value,
  attention = true,
  team = true,
}: {
  value: TeamControls | null;
  attention?: boolean;
  team?: boolean;
}) {
  const m = useMessages();
  return (
    <ThreadNow
      attention={value && attention ? teamAttentionNowItem(value, m) : null}
      team={value && team ? teamNowItem(value, m) : null}
      work={null}
      goal={null}
    />
  );
}

function IdleThreadNow({ environmentId }: { environmentId: EnvironmentId }) {
  const team = useTeamLifecycle(scopeThreadRef(environmentId, parentThreadId));
  return <ThreadNow attention={team.attention} team={team.now} work={null} goal={null} />;
}

const gate: TeamPendingAction = {
  kind: "gate_command",
  actionId: "gate-approval",
  digest: "gate-digest-abcdef",
  nodeId: "verify",
  executable: "pnpm",
  args: ["run", "check with spaces", "--filter=apps/web"],
  cwd: "integration",
};
const publish: TeamPendingAction = {
  kind: "publish_checkout",
  actionId: "publish-approval",
  digest: "publish-digest-123",
  dirtyParentFiles: ["src/edited.ts"],
  repositories: [
    {
      root: "/repo",
      baseHeadSha: "base-sha",
      integratedSha: "integrated-sha",
      dirtyParentFiles: ["src/edited.ts"],
      published: false,
    },
  ],
};

function awaitingRun() {
  return teamRun({
    status: "paused_approval",
    pendingActions: [gate, publish],
    pendingWorkerRequests: [
      {
        childThreadId: workerThreadId,
        requestId: RuntimeRequestId.make("worker-question"),
        kind: "user_input",
        createdAt,
      },
    ],
  });
}

describe("team now and inspector", () => {
  it("stays empty while idle and opens Studio from the active team pill", async () => {
    using test = fixture("idle");
    const value = controls(test.environmentId, teamRun());
    const ref = scopeThreadRef(test.environmentId, parentThreadId);
    useRightPanelStore.getState().open(ref, "diff");
    await using screen = await render(
      test.wrap(<IdleThreadNow environmentId={test.environmentId} />),
    );
    expect(screen.container.querySelectorAll("[data-thread-now-line]")).toHaveLength(0);
    await screen.rerender(test.wrap(<TeamNow value={value} />));
    expect(screen.container.querySelectorAll("[data-thread-now-line]")).toHaveLength(1);
    await expect.element(screen.getByText("Deliver the feature")).not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Open Studio" }).click();
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panel.activeSurfaceId).toBe("team:team-1");
    expect(panel.surfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "diff", kind: "diff" }),
        expect.objectContaining({
          id: "team:team-1",
          kind: "team",
          coordinatorThreadId: parentThreadId,
          teamId: "team-1",
        }),
      ]),
    );
    await expect.element(screen.getByText("Deliver the feature")).not.toBeInTheDocument();
  });

  it("pages the visible Stage gate log and appends new output", async () => {
    const first = "Initial gate output\n";
    let output = first + "x".repeat(65_536 - first.length) + "\nSecond page output\n";
    const initialBytes = output.length;
    const node = () =>
      teamNode({
        status: "running",
        gate: { artifactId: "gate-log", outputBytes: output.length, tailPreview: "" },
      });
    const run = teamRun({
      dag: {
        phases: [
          {
            id: "verification",
            title: "Verification",
            nodes: [{ id: "verify", title: "Run checks", kind: "gate", dependsOn: [] }],
          },
        ],
      },
      nodeStates: { verify: node() },
    });
    using test = fixture("gate-paging", fullScopes, false, run);
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(
        Effect.succeed({ teamId: run.teamId, parentThreadId, attempts: [], events: [] }),
      );
    using read = vi
      .spyOn(serverEnvironment.team.readArtifact, "run")
      .mockImplementation((_registry, { input }) => {
        const offset = input.byteOffset ?? 0;
        const next = Math.min(offset + (input.byteLimit ?? output.length), output.length);
        return Effect.succeed({
          teamId: input.teamId,
          artifactId: input.artifactId,
          kind: "gates" as const,
          text: output.slice(offset, next),
          byteOffset: offset,
          nextByteOffset: next,
          totalBytes: output.length,
          eof: next === output.length,
        });
      });
    const studio = () =>
      test.wrap(
        <TeamStudioPanel
          environmentId={test.environmentId}
          coordinatorThreadId={parentThreadId}
          teamId={run.teamId}
        />,
      );
    await using screen = await render(studio());
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Second page output"));
    expect(screen.container.textContent).toContain("Initial gate output");
    const offsets = () => read.mock.calls.map(([, { input }]) => input.byteOffset);
    expect(offsets()).toEqual([0, 65_536]);

    output += "More live output\n";
    test.updateRun({ ...run, nodeStates: { verify: node() } });
    await vi.waitFor(() => expect(screen.container.textContent).toContain("More live output"));
    expect(screen.container.textContent).toContain("Initial gate output");
    expect(screen.container.textContent).toContain("Second page output");
    expect(offsets()).toEqual([0, 65_536, initialBytes]);

    await screen.getByRole("button", { name: "Graph", exact: true }).click();
    output += "Output while hidden\n";
    test.updateRun({ ...run, nodeStates: { verify: node() } });
    expect(offsets()).toEqual([0, 65_536, initialBytes]);
    await screen.getByRole("button", { name: "Stage", exact: true }).click();
    await vi.waitFor(() => expect(screen.container.textContent).toContain("Output while hidden"));
    expect(offsets()).toEqual([0, 65_536, initialBytes, 0, 65_536]);
    expect(history).toHaveBeenCalled();
  });

  it("does not request gate output without terminal read permission", async () => {
    const run = teamRun({
      dag: {
        phases: [
          {
            id: "verification",
            title: "Verification",
            nodes: [{ id: "verify", title: "Run checks", kind: "gate", dependsOn: [] }],
          },
        ],
      },
      nodeStates: {
        verify: teamNode({
          status: "running",
          gate: { artifactId: "gate-log", outputBytes: 42, tailPreview: "" },
        }),
      },
    });
    using test = fixture(
      "gate-no-read",
      [AuthOrchestrationReadScope, AuthTerminalOperateScope],
      false,
      run,
    );
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(
        Effect.succeed({ teamId: run.teamId, parentThreadId, attempts: [], events: [] }),
      );
    using read = vi.spyOn(serverEnvironment.team.readArtifact, "run");
    await using screen = await render(
      test.wrap(
        <TeamStudioPanel
          environmentId={test.environmentId}
          coordinatorThreadId={parentThreadId}
          teamId={run.teamId}
        />,
      ),
    );
    await expect.element(screen.getByText("Run checks").first()).toBeVisible();
    await expect.element(screen.getByText("Terminal permission required")).toBeVisible();
    expect(read).not.toHaveBeenCalled();
    expect(history).toHaveBeenCalled();
  });

  it("pauses, resumes and stops a run only when operation is allowed", async () => {
    using test = fixture("run-controls");
    const value = controls(
      test.environmentId,
      teamRun({
        dag: {
          phases: [
            {
              id: "plan",
              title: "Plan",
              nodes: [{ id: "plan", title: "Plan", kind: "gate", dependsOn: [] }],
            },
            {
              id: "build",
              title: "Build",
              nodes: [{ id: "build", title: "Build", kind: "gate", dependsOn: ["plan"] }],
            },
          ],
        },
        nodeStates: {
          plan: teamNode({ status: "succeeded" }),
          build: teamNode({ status: "running" }),
        },
      }),
    );
    await using screen = await render(test.wrap(<TeamNow value={value} attention={false} />));
    await expect.element(screen.getByText("Phase 2/2 · V1 · 1 active")).toBeVisible();
    await screen.getByRole("button", { name: "Team controls" }).click();
    await page.getByRole("menuitem", { name: "Pause" }).click();
    await screen.getByRole("button", { name: "Team controls" }).click();
    await page.getByRole("menuitem", { name: "Stop entire team" }).click();
    const paused = { ...value, run: { ...value.run, status: "paused" as const } };
    await screen.rerender(test.wrap(<TeamNow value={paused} attention={false} />));
    await screen.getByRole("button", { name: "Team controls" }).click();
    await page.getByRole("menuitem", { name: "Resume" }).click();
    expect(value.onCommand.mock.calls.map(([command]) => command)).toEqual([
      { type: "pause" },
      { type: "cancel" },
      { type: "resume" },
    ]);
    await screen.rerender(
      test.wrap(<TeamNow value={{ ...paused, canOperate: false }} attention={false} />),
    );
    await expect
      .element(screen.getByRole("button", { name: "Team controls" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Open Studio" })).toBeVisible();
  });

  it("counts exhausted rework separately and retries the correct nodes", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1280, 800);
    using test = fixture("exhausted");
    const value = controls(
      test.environmentId,
      teamRun({
        status: "paused",
        dag: {
          phases: [
            {
              id: "phase",
              title: "Build",
              nodes: [
                {
                  id: "build",
                  title: "Build worker",
                  kind: "agent",
                  task: "Build",
                  capability: "coder",
                  isolation: "shared",
                  dependsOn: [],
                },
                {
                  id: "verify",
                  title: "Verify gate",
                  kind: "gate",
                  dependsOn: ["build"],
                  onFailure: { rework: ["build"], maxReworks: 1 },
                },
                {
                  id: "pending",
                  title: "Still retrying",
                  kind: "gate",
                  dependsOn: [],
                  onFailure: { rework: [], maxReworks: 2 },
                },
              ],
            },
          ],
        },
        nodeStates: {
          build: teamNode({ status: "failed", reworkCount: 2 }),
          verify: teamNode({ status: "blocked", reworkCount: 1 }),
          pending: teamNode({ status: "failed", reworkCount: 1 }),
        },
      }),
    );
    await using screen = await render(test.wrap(<TeamNow value={value} team={false} />));
    await expect.element(screen.getByText("+1 more awaiting action")).toBeVisible();
    await screen.getByRole("button", { name: "Review" }).click();
    await expect.element(screen.getByText("Build worker")).toBeVisible();
    await expect.element(screen.getByText("Verify gate")).toBeVisible();
    expect(screen.container.textContent).not.toContain("Still retrying");
    await screen.getByRole("button", { name: "Retry" }).first().click();
    await screen.getByRole("button", { name: "Retry" }).nth(1).click();
    expect(value.onCommand.mock.calls.map(([command]) => command)).toEqual([
      { type: "retry", target: "node", nodeId: "build" },
      { type: "retry", target: "gate", nodeId: "verify" },
    ]);
  });

  it("counts all attention and preserves the command, cwd and digest while denying missing grants", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    await page.viewport(1280, 800);
    using test = fixture("denied", [AuthOrchestrationOperateScope]);
    const value = controls(test.environmentId, awaitingRun());
    await using screen = await render(test.wrap(<TeamNow value={value} team={false} />));
    await expect.element(screen.getByText("+2 more awaiting action")).toBeVisible();
    expect(screen.getByRole("alert").element().textContent).toContain("Review gate command");
    await expect
      .element(screen.getByText("gate-digest-abcdef", { exact: false }))
      .not.toBeInTheDocument();
    await screen.getByRole("button", { name: "Review" }).click();
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[role="region"][aria-label="Output"]')).not.toBeNull(),
    );
    expect(screen.container.textContent).toContain("pnpm");
    expect(screen.container.textContent).toContain("'check with spaces'");
    expect(screen.container.textContent).toContain("--filter=apps/web");
    expect(screen.container.textContent).not.toContain('["pnpm"');
    await expect.element(screen.getByText(/Integration worktree/)).toBeVisible();
    const approvalScope = screen.getByRole("button", { name: "One-time approval" }).first();
    await userEvent.hover(approvalScope);
    await expect.element(page.getByText("gate-digest-abcdef")).toBeVisible();
    await expect.element(page.getByText("publish-digest-123")).not.toBeInTheDocument();
    await userEvent.unhover(approvalScope);
    await expect.element(screen.getByText("Terminal permission required")).toBeVisible();
    await expect
      .element(screen.getByText("Source control write permission required"))
      .toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Approve" }).nth(0)).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "Approve" }).nth(1)).toBeDisabled();
    await screen.getByRole("button", { name: "Reject" }).first().click();
    expect(value.onCommand).toHaveBeenCalledExactlyOnceWith({
      type: "rejectAction",
      actionId: "gate-approval",
      kind: "gate_command",
    });
    await screen.getByRole("button", { name: "Open worker thread" }).click();
    expect(value.onOpenWorker).toHaveBeenCalledExactlyOnceWith(workerThreadId);
  });

  it("approves only the displayed gate or publish action and its digest", async () => {
    using test = fixture("allowed");
    const value = controls(test.environmentId, awaitingRun());
    await using screen = await render(test.wrap(<TeamNow value={value} team={false} />));
    await screen.getByRole("button", { name: "Review" }).click();
    await expect.element(screen.getByRole("button", { name: "Approve" }).first()).toBeEnabled();
    await screen.getByRole("button", { name: "Approve" }).first().click();
    await screen.getByRole("button", { name: "Approve" }).nth(1).click();
    expect(value.onCommand.mock.calls.map(([command]) => command)).toEqual([
      {
        type: "approveAction",
        actionId: "gate-approval",
        kind: "gate_command",
        digest: "gate-digest-abcdef",
      },
      {
        type: "approveAction",
        actionId: "publish-approval",
        kind: "publish_checkout",
        digest: "publish-digest-123",
      },
    ]);
  });

  it("approves the displayed Studio gate against the current run revision", async () => {
    const run = teamRun({
      teamId: "studio-approval-run",
      revision: 17,
      status: "paused_approval",
      pendingActions: [gate],
    });
    const nextGate = {
      ...gate,
      actionId: "next-gate-approval",
      digest: "next-gate-digest",
      args: ["run", "updated check"],
    };
    const nextRun = { ...run, revision: 21, seq: run.seq + 1, pendingActions: [nextGate] };
    using test = fixture("studio-approval", fullScopes, false, run);
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(
        Effect.succeed({ teamId: run.teamId, parentThreadId, attempts: [], events: [] }),
      );
    using send = vi
      .spyOn(serverEnvironment.team.command, "run")
      .mockReturnValue(Effect.succeed({ revision: 22, seq: 6, status: "paused_approval" }));
    await using screen = await render(
      test.wrap(
        <TeamStudioPanel
          environmentId={test.environmentId}
          coordinatorThreadId={parentThreadId}
          teamId={run.teamId}
        />,
      ),
    );
    const triage = screen.getByRole("region", { name: "Needs attention" });
    const displayedCommand = () =>
      triage.element().querySelector('[role="region"][aria-label="Output"]')?.parentElement
        ?.textContent;
    await vi.waitFor(() =>
      expect(displayedCommand()).toContain("pnpm run 'check with spaces' --filter=apps/web"),
    );
    await userEvent.hover(triage.getByRole("button", { name: "One-time approval" }));
    await expect.element(page.getByText(gate.digest, { exact: true })).toBeVisible();
    await userEvent.unhover(triage.getByRole("button", { name: "One-time approval" }));
    await triage.getByRole("button", { name: "Approve" }).click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[1]).toEqual({
      environmentId: test.environmentId,
      input: {
        threadId: run.parentThreadId,
        teamId: run.teamId,
        expectedRevision: run.revision,
        requestId: expect.any(String),
        command: {
          type: "approveAction",
          actionId: gate.actionId,
          kind: gate.kind,
          digest: gate.digest,
        },
      },
    });

    test.updateRun(nextRun);
    await vi.waitFor(() => expect(displayedCommand()).toContain("pnpm run 'updated check'"));
    await userEvent.hover(triage.getByRole("button", { name: "One-time approval" }));
    await expect.element(page.getByText(nextGate.digest, { exact: true })).toBeVisible();
    await userEvent.unhover(triage.getByRole("button", { name: "One-time approval" }));
    await triage.getByRole("button", { name: "Approve" }).click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls[1]?.[1]).toEqual({
      environmentId: test.environmentId,
      input: {
        threadId: nextRun.parentThreadId,
        teamId: nextRun.teamId,
        expectedRevision: nextRun.revision,
        requestId: expect.any(String),
        command: {
          type: "approveAction",
          actionId: nextGate.actionId,
          kind: nextGate.kind,
          digest: nextGate.digest,
        },
      },
    });
    expect(history).toHaveBeenCalled();
  });

  it("inspects failed work, retries exhausted nodes and reads versioned shared memory in Studio", async () => {
    const run = teamRun({
      status: "paused",
      reqVersion: 2,
      dag: {
        phases: [
          {
            id: "phase-1",
            title: "Build and verify",
            nodes: [
              {
                id: "build",
                title: "Build worker",
                kind: "agent",
                task: "Implement",
                capability: "coder",
                isolation: "worktree",
                dependsOn: [],
              },
              {
                id: "verify",
                title: "Verify gate",
                kind: "gate",
                dependsOn: ["build"],
                onFailure: { rework: ["build"], maxReworks: 1 },
              },
            ],
          },
        ],
      },
      nodeStates: {
        build: teamNode({
          status: "failed",
          childThreadId: workerThreadId,
          stale: true,
          attempt: 2,
          reworkCount: 2,
          resolvedModel: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-code" },
          output: { status: "failed", basedOnReqVersion: 1, summary: "Build needs attention" },
        }),
        verify: teamNode({ status: "blocked", reworkCount: 1 }),
      },
      ledger: {
        reqVersion: 2,
        goal: "Deliver the feature",
        constraints: { scope: "web only" },
        contracts: { api: "stable" },
        facts: { discovery: "existing code" },
        stepArtifacts: { build: ["patch.diff", "notes.md"] },
        amendments: [{ reqVersion: 2, summary: "Add coverage", updatedAt: createdAt }],
      },
    });
    using test = fixture("dag", fullScopes, false, run);
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(
        Effect.succeed({ teamId: run.teamId, parentThreadId, attempts: [], events: [] }),
      );
    using send = vi
      .spyOn(serverEnvironment.team.command, "run")
      .mockReturnValue(
        Effect.succeed({ revision: run.revision + 1, seq: run.seq + 1, status: "paused" }),
      );
    await using screen = await render(
      test.wrap(
        <TeamStudioPanel
          environmentId={test.environmentId}
          coordinatorThreadId={parentThreadId}
          teamId={run.teamId}
        />,
      ),
    );
    await vi.waitFor(() =>
      expect(screen.container.querySelector('[data-team-node="build"]')).not.toBeNull(),
    );
    await page.elementLocator(screen.container.querySelector('[data-team-node="build"]')!).click();
    await expect.element(screen.getByText("Build needs attention")).toBeVisible();
    await expect.element(screen.getByText(/Stale/).first()).toBeVisible();
    await expect.element(screen.getByText(/Attempt 2/).first()).toBeVisible();
    await screen.getByRole("button", { name: "Open worker thread" }).click();
    expect(
      selectThreadRightPanelState(
        useRightPanelStore.getState().byThreadKey,
        scopeThreadRef(test.environmentId, parentThreadId),
      ).surfaces,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: `thread:${workerThreadId}`, kind: "thread" }),
      ]),
    );
    const triage = screen.getByRole("region", { name: "Needs attention" });
    await triage.getByRole("button", { name: "Retry" }).first().click();
    await triage.getByRole("button", { name: "Retry" }).nth(1).click();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    expect(send.mock.calls.map(([, request]) => request.input.command)).toEqual([
      { type: "retry", target: "node", nodeId: "build" },
      { type: "retry", target: "gate", nodeId: "verify" },
    ]);
    await screen.getByRole("button", { name: "Shared memory" }).click();
    const memory = page.elementLocator(
      screen.container.querySelector('button[aria-label="Shared memory"]')!.parentElement!,
    );
    for (const text of [
      "Add coverage",
      "web only",
      "stable",
      "existing code",
      "patch.diff",
      "notes.md",
    ]) {
      await expect.element(memory.getByText(text, { exact: false })).toBeVisible();
    }
    expect(history).toHaveBeenCalled();
  });

  it.each([
    {
      status: "paused_conflict" as const,
      label: "Merge conflict",
      file: "src/conflict.ts",
      action: "Retry with coder",
      command: { type: "resolveConflict", strategy: "coder" },
    },
    {
      status: "paused_dirty_parent" as const,
      label: "Parent checkout has changes",
      file: "src/local.ts",
      action: "Retry publish",
      command: { type: "retry", target: "publish" },
    },
  ])("offers recovery for $status", async ({ status, label, file, action, command }) => {
    using test = fixture(status);
    const value = controls(
      test.environmentId,
      teamRun({
        status,
        integration: {
          worktreePath: "/repo/integration",
          ref: "team-ref",
          baseHeadSha: "base",
          integratedSha: null,
          conflictedFiles: ["src/conflict.ts"],
          dirtyParentFiles: ["src/local.ts"],
          patchArtifactId: null,
        },
      }),
    );
    await using screen = await render(test.wrap(<TeamNow value={value} team={false} />));
    await expect.element(screen.getByText(label)).toBeVisible();
    await screen.getByRole("button", { name: "Review" }).click();
    await expect.element(screen.getByText("/repo/integration")).toBeVisible();
    await expect.element(screen.getByText(file)).toBeVisible();
    if (status === "paused_conflict") {
      await expect
        .element(screen.getByRole("button", { name: "Open conflict worktree" }))
        .toBeDisabled();
      await screen.getByRole("button", { name: "Check resolution" }).click();
      expect(value.onCommand).toHaveBeenCalledWith({ type: "resolveConflict", strategy: "manual" });
    }
    await screen.getByRole("button", { name: action }).click();
    await screen.getByRole("button", { name: "Skip publish" }).click();
    expect(value.onCommand).toHaveBeenCalledWith(command);
    expect(value.onCommand).toHaveBeenCalledWith({ type: "skipPublish" });
  });
});

describe("team timeline cards", () => {
  it.each([
    {
      outcome: "published",
      label: "Published",
      status: "completed",
      statusLabel: "Team completed",
    },
    {
      outcome: "partial",
      label: "Partially published",
      status: "completed",
      statusLabel: "Team completed",
    },
    {
      outcome: "patch_kept",
      label: "Patch kept",
      status: "completed",
      statusLabel: "Team completed",
    },
    {
      outcome: "conflict",
      label: "Merge conflict",
      status: "completed",
      statusLabel: "Team completed",
    },
    {
      outcome: "none",
      label: "Nothing published",
      status: "cancelled",
      statusLabel: "Team cancelled",
    },
  ] as const)(
    "shows $outcome separately from the run status on the mission receipt",
    async ({ outcome, label, status, statusLabel }) => {
      using test = fixture(`receipt-${outcome}`);
      const summary = teamSummary({ status, publishOutcome: outcome });
      using get = vi.spyOn(serverEnvironment.team.get, "run").mockReturnValue(
        Effect.succeed({
          activeRun: teamRun({ status, publishOutcome: outcome }),
          proposals: [],
          archivedRuns: [],
        }),
      );
      await using screen = await render(
        test.wrap(<TeamRunSummaryCard environmentId={test.environmentId} summary={summary} />),
      );
      const statusBadge = screen.getByText(statusLabel, { exact: true });
      const outcomeBadge = screen.getByText(label, { exact: true });
      await expect.element(statusBadge).toBeVisible();
      await expect.element(outcomeBadge).toBeVisible();
      expect(statusBadge.element().getAttribute("data-slot")).toBe("badge");
      expect(outcomeBadge.element().getAttribute("data-slot")).toBe("badge");
      expect(outcomeBadge.element()).not.toBe(statusBadge.element());
      await vi.waitFor(() => expect(get).toHaveBeenCalled());
    },
  );

  it("continues an open Studio into the archived terminal snapshot", async () => {
    const live = teamRun({ revision: 3 });
    const summary = teamSummary({ revision: 4, status: "completed", publishOutcome: "patch_kept" });
    const terminal = teamRun({
      revision: 4,
      status: "completed",
      completedAt: summary.completedAt,
      publishOutcome: "patch_kept",
      ledger: { ...live.ledger, goal: "Final result from the archived snapshot" },
    });
    using test = fixture("terminal-transition", fullScopes, false, live);
    const result = Promise.withResolvers<{
      activeRun: TeamSnapshot;
      proposals: [];
      archivedRuns: [];
    }>();
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.promise(() => result.promise));
    using history = vi
      .spyOn(serverEnvironment.team.history, "run")
      .mockReturnValue(
        Effect.succeed({ teamId: live.teamId, parentThreadId, attempts: [], events: [] }),
      );
    await using screen = await render(
      test.wrap(
        <TeamStudioPanel
          environmentId={test.environmentId}
          coordinatorThreadId={parentThreadId}
          teamId={live.teamId}
        />,
      ),
    );
    await expect.element(screen.getByText("Deliver the feature")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Team controls" })).toBeVisible();

    test.registry
      .getNodes()
      .get(serverEnvironment.team.threadAtom(scopeThreadRef(test.environmentId, parentThreadId)))!
      .setInitialValue(
        AsyncResult.success({ activeRun: null, proposals: [], archivedRuns: [summary] }),
      );
    await expect.element(screen.getByText("Patch kept")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Team controls" }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByText("Deliver the feature")).toBeVisible();
    expect(get).toHaveBeenCalledWith(expect.anything(), {
      environmentId: test.environmentId,
      input: { threadId: parentThreadId, teamId: live.teamId },
    });

    result.resolve({ activeRun: terminal, proposals: [], archivedRuns: [] });
    await expect.element(screen.getByText("Final result from the archived snapshot")).toBeVisible();
    await expect.element(screen.getByText("Patch kept")).toBeVisible();
    await expect
      .element(screen.getByRole("button", { name: "Team controls" }))
      .not.toBeInTheDocument();
    expect(history).toHaveBeenCalled();
  });

  it.each([
    {
      decision: "accept" as const,
      button: "Start Team",
      status: "accepted" as const,
      shown: "Team started",
    },
    {
      decision: "decline" as const,
      button: "No, do it directly",
      status: "declined" as const,
      shown: "Team declined",
    },
  ])("responds to a proposal with $decision", async ({ decision, button, status, shown }) => {
    using test = fixture(`proposal-${decision}`);
    const proposal = teamProposal();
    await using screen = await render(
      test.wrap(<TeamProposalCard environmentId={test.environmentId} proposal={proposal} />),
    );
    using respond = vi
      .spyOn(serverEnvironment.team.respond, "run")
      .mockReturnValue(Effect.succeed({ status }));
    await screen.getByRole("button", { name: button }).click();
    await expect.element(screen.getByText(shown)).toBeVisible();
    expect(respond).toHaveBeenCalledOnce();
    expect(respond.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: {
        threadId: parentThreadId,
        proposalId: proposal.proposalId,
        decision,
      },
    });
    expect(respond.mock.calls[0]?.[1].input.requestId).toBeTruthy();
  });

  it("does not offer proposal decisions without the orchestration grant", async () => {
    using test = fixture("proposal-denied", [AuthOrchestrationReadScope]);
    await using screen = await render(
      test.wrap(<TeamProposalCard environmentId={test.environmentId} proposal={teamProposal()} />),
    );
    await expect.element(screen.getByRole("button", { name: "Start Team" })).toBeDisabled();
    await expect.element(screen.getByRole("button", { name: "No, do it directly" })).toBeDisabled();
  });

  it("loads an archived Studio by fixed run id even with no active team", async () => {
    using test = fixture("archived-studio");
    const run = teamRun({ teamId: "archive", status: "completed", publishOutcome: "patch_kept" });
    const target = {
      environmentId: test.environmentId,
      input: { threadId: parentThreadId, teamId: run.teamId },
    };
    using get = vi
      .spyOn(serverEnvironment.team.get, "run")
      .mockReturnValue(Effect.succeed({ activeRun: run, proposals: [], archivedRuns: [] }));
    using history = vi.spyOn(serverEnvironment.team.history, "run").mockReturnValue(
      Effect.succeed({
        teamId: run.teamId,
        parentThreadId,
        attempts: [],
        events: [
          {
            seq: 1,
            kind: "user_change_submitted",
            nodeId: null,
            reqVersion: 1,
            at: createdAt,
            summary: "Include mobile",
          },
        ],
      }),
    );
    await using screen = await render(
      test.wrap(
        <TeamStudioPanel
          environmentId={test.environmentId}
          coordinatorThreadId={parentThreadId}
          teamId={run.teamId}
        />,
      ),
    );
    await expect.element(screen.getByText("Patch kept")).toBeVisible();
    await screen.getByRole("button", { name: "Timeline", exact: true }).click();
    await expect.element(screen.getByText(/Include mobile/)).toBeVisible();
    expect(get.mock.calls[0]?.[1]).toEqual(target);
    expect(history.mock.calls[0]?.[1]).toEqual(target);
  });

  it("replays the specified archived run in Studio with its publication outcome", async () => {
    using test = fixture("archive");
    const summary = teamSummary({ teamId: "archive-run", publishOutcome: "patch_kept" });
    const ref = scopeThreadRef(test.environmentId, parentThreadId);
    useRightPanelStore.getState().open(ref, "diff");
    using get = vi.spyOn(serverEnvironment.team.get, "run").mockReturnValue(
      Effect.succeed({
        activeRun: teamRun({
          teamId: summary.teamId,
          status: "completed",
          dag: {
            phases: [
              {
                id: "verification",
                title: "Verification",
                nodes: [{ id: "verify", title: "Verify", kind: "gate", dependsOn: [] }],
              },
            ],
          },
        }),
        proposals: [],
        archivedRuns: [],
      }),
    );
    await using screen = await render(
      test.wrap(<TeamRunSummaryCard environmentId={test.environmentId} summary={summary} />),
    );
    await expect.element(screen.getByText("Patch kept")).toBeVisible();
    await expect.element(screen.getByText(/Nodes\s+1/)).toBeVisible();
    expect(get).toHaveBeenCalledOnce();
    expect(get.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: { threadId: parentThreadId, teamId: summary.teamId },
    });
    await screen.getByRole("button", { name: "Replay in Studio" }).click();
    const panel = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panel.activeSurfaceId).toBe("team:archive-run");
    expect(panel.surfaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "diff", kind: "diff" }),
        expect.objectContaining({
          id: "team:archive-run",
          kind: "team",
          coordinatorThreadId: parentThreadId,
          teamId: summary.teamId,
        }),
      ]),
    );
  });
});

describe("team lifecycle helpers", () => {
  it("waits for the first team index before restoring a cached thread only while connected", async () => {
    using test = fixture("initial-index", fullScopes, true);
    function RestoreState() {
      const { loading } = useTeamLifecycle(scopeThreadRef(test.environmentId, parentThreadId));
      return <div data-loading={loading} />;
    }
    await using screen = await render(test.wrap(<RestoreState />));
    const loading = () =>
      screen.container.querySelector("[data-loading]")?.getAttribute("data-loading");
    expect(loading()).toBe("true");
    const connections = test.registry
      .getNodes()
      .get(environmentSummaries.connectedEnvironmentIdsAtom)!;
    connections.setInitialValue([]);
    await vi.waitFor(() => expect(loading()).toBe("false"));
    connections.setInitialValue([test.environmentId]);
    await vi.waitFor(() => expect(loading()).toBe("true"));
    test.registry
      .getNodes()
      .get(serverEnvironment.team.indexAtom(test.environmentId))!
      .setInitialValue(new Map());
    await vi.waitFor(() => expect(loading()).toBe("false"));
  });

  it("removes only this team's background work by task prefix or worker thread", () => {
    const run = teamRun({ nodeStates: { build: teamNode({ childThreadId: workerThreadId }) } });
    const unrelated = ThreadId.make("unrelated-worker");
    const tasks: OrchestrationV2PendingBackgroundTask[] = [
      { taskId: "team/team-1/build", kind: "command" },
      { taskId: "worker-command", kind: "command", sourceThreadId: workerThreadId },
      { taskId: "worker-subagent", kind: "subagent", childThreadId: workerThreadId },
      { taskId: "team/team-2/build", kind: "command" },
      { taskId: "other-subagent", kind: "subagent", childThreadId: unrelated },
    ];
    expect(nonTeamTasks(tasks, run).map((task) => task.taskId)).toEqual([
      "team/team-2/build",
      "other-subagent",
    ]);
    expect(nonTeamTasks(tasks, null)).toBe(tasks);
  });

  it("prioritizes an unresponsive stop, then team, work and child attention", () => {
    const item = (id: string) => ({ id, title: id, icon: null });
    const stop = item("stop"),
      team = item("team"),
      work = item("work"),
      child = item("child");
    expect(resolveTeamAttention(true, stop, team, work, child)).toBe(stop);
    expect(resolveTeamAttention(false, stop, team, work, child)).toBe(team);
    expect(resolveTeamAttention(false, stop, null, work, child)).toBe(work);
    expect(resolveTeamAttention(false, stop, null, null, child)).toBe(child);
    expect(resolveTeamAttention(false, stop, null, null, null)).toBeNull();
  });
});
