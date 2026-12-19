import { RegistryContext, useAtomInitialValues } from "@effect/atom-react";
import {
  AuthOrchestrationReadScope,
  EnvironmentId,
  ProjectId,
  ThreadId,
  WorkbenchRpcError,
  type AuthSessionState,
  type BuildRun,
  type TeamDagNode,
  type TeamNodeState,
  type TeamRunHistory,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";
import { page } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../../test/render";
import { environmentSession } from "../../../state/session";
import { serverEnvironment } from "../../../state/server";
import { GateLog } from "./GateLog";
import { TeamConvergenceSpine } from "./TeamConvergenceSpine";
import TeamGraphView from "./TeamGraphView";
import { TeamNodeInspectorDrawer } from "./TeamNodeInspectorDrawer";
import { TeamTimelineView } from "./TeamTimelineView";
import { useStudioState, type Studio } from "./teamStudio";

const environmentId = EnvironmentId.make("build-primitives-test");
const parentThreadId = ThreadId.make("build-primitives-parent");
const projectId = ProjectId.make("build-primitives-project");
const at = (second: number) => `2026-11-01T00:00:${String(second).padStart(2, "0")}.000Z`;

function nodeState(overrides: Partial<TeamNodeState>): TeamNodeState {
  return {
    status: "pending",
    childThreadId: null,
    resolvedModel: null,
    basedOnReqVersion: 2,
    stale: false,
    attempt: 1,
    reworkCount: 0,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

const nodes: TeamDagNode[] = [
  {
    kind: "agent",
    id: "build",
    title: "Build worker",
    capability: "coder",
    task: "Implement the feature",
    isolation: "shared",
    dependsOn: [],
  },
  {
    kind: "gate",
    id: "verify",
    title: "Verify build",
    dependsOn: ["build"],
    command: { executable: "npm", args: ["test"], cwd: "integration" },
    onFailure: { rework: ["build"], maxReworks: 2 },
  },
];
const run: BuildRun = {
  teamId: "build-primitives-run",
  parentThreadId,
  projectId,
  status: "paused",
  reqVersion: 2,
  createdAt: at(0),
  completedAt: null,
  pendingActions: [],
  integration: null,
  nodeStates: {
    build: nodeState({
      status: "succeeded",
      attempt: 2,
      startedAt: at(30),
      completedAt: at(40),
      output: { status: "success", basedOnReqVersion: 2, summary: "Implementation ready" },
    }),
    verify: nodeState({
      status: "failed",
      startedAt: at(45),
      completedAt: at(55),
      reworkCount: 1,
      gate: { artifactId: "gate-output", outputBytes: 12, tailPreview: "", exitCode: 1 },
    }),
  },
};
const records: TeamRunHistory = {
  teamId: run.teamId,
  parentThreadId,
  attempts: [
    {
      attemptSeq: 1,
      nodeId: "build",
      attempt: 1,
      status: "failed",
      reqVersion: 1,
      childThreadId: null,
      resolvedModel: null,
      startedAt: at(10),
      completedAt: at(20),
      reason: "Earlier build needs a migration",
      reworkCount: 0,
    },
  ],
  events: [
    { seq: 1, at: at(0), kind: "run_started", reqVersion: 1, nodeId: null, summary: "Started" },
    {
      seq: 2,
      at: at(55),
      kind: "gate_finished",
      reqVersion: 2,
      nodeId: "verify",
      summary: "failed",
    },
  ],
};

it("retries a failed gate log read and joins all artifact pages", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const output = "FAIL auth test\nExpected a valid session\n";
  let fail = true;
  using read = vi
    .spyOn(serverEnvironment.workbench.readArtifact, "run")
    .mockImplementation((_registry, { input }) => {
      if (fail) {
        fail = false;
        return Effect.fail(new WorkbenchRpcError({ code: "unavailable", message: "Disconnected" }));
      }
      const offset = input.byteOffset ?? 0;
      const end = offset === 0 ? 15 : output.length;
      return Effect.succeed({
        artifactId: input.artifactId,
        kind: "gate_log",
        text: output.slice(offset, end),
        byteOffset: offset,
        nextByteOffset: end,
        totalBytes: output.length,
        eof: end === output.length,
      });
    });
  await using screen = await render(
    <RegistryContext value={registry}>
      <GateLog
        environmentId={environmentId}
        threadId={parentThreadId}
        gate={{
          artifactId: "gate-output",
          outputBytes: output.length,
          tailPreview: "",
          exitCode: 1,
        }}
      />
    </RegistryContext>,
  );
  await screen.getByRole("button", { name: "Retry loading output" }).click();
  await expect.element(screen.getByText(/Expected a valid session/)).toBeVisible();
  expect(read.mock.calls.map(([, request]) => request.input)).toMatchObject([
    { threadId: parentThreadId, kind: "gate_log", artifactId: "gate-output", byteOffset: 0 },
    { threadId: parentThreadId, kind: "gate_log", artifactId: "gate-output", byteOffset: 0 },
    { threadId: parentThreadId, kind: "gate_log", artifactId: "gate-output", byteOffset: 15 },
  ]);
});

it("connects Build graph, gate details and historical timeline selection", async () => {
  const registry = AtomRegistry.make();
  using _registry = { [Symbol.dispose]: () => registry.dispose() };
  const retry = vi.fn();
  const session: AuthSessionState = {
    authenticated: true,
    scopes: [AuthOrchestrationReadScope],
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
  function StudioHarness() {
    useAtomInitialValues([
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
    ]);
    const ui = useStudioState(environmentId, run);
    const studio: Studio = {
      controls: { environmentId, run, canOperate: true, onRetry: retry, onOpenWorker: () => {} },
      ui,
      nodes,
      records,
      memory: [
        { key: "contract", value: "API remains stable", producers: ["build"], readers: ["verify"] },
      ],
      providers: [],
      profiles: {},
      labels: { coder: "Implementation" },
    };
    return (
      <div style={{ width: 960, height: 900, display: "flex", flexDirection: "column" }}>
        <nav>
          <button type="button" onClick={() => ui.switchLens("graph")}>
            Graph
          </button>
          <button type="button" onClick={() => ui.switchLens("timeline")}>
            Timeline
          </button>
        </nav>
        <TeamConvergenceSpine studio={studio} />
        {ui.activeLens === "graph" && <TeamGraphView studio={studio} />}
        {ui.activeLens === "timeline" && <TeamTimelineView studio={studio} />}
        {ui.selectedNodeId && (
          <TeamNodeInspectorDrawer studio={studio} nodeId={ui.selectedNodeId} />
        )}
      </div>
    );
  }
  await using screen = await render(
    <RegistryContext value={registry}>
      <StudioHarness />
    </RegistryContext>,
  );

  await expect.element(screen.getByText("Terminal permission required")).toBeVisible();
  await screen.getByRole("button", { name: /Verify build/ }).click();
  const details = screen.getByRole("complementary", { name: "Node details" });
  await expect.element(details.getByText(/npm test/)).toBeVisible();
  await expect.element(details.getByText("Terminal permission required")).toBeVisible();
  await expect.element(details.getByText(/1\/2/)).toBeVisible();
  await details.getByRole("button", { name: "Retry" }).click();
  expect(retry).toHaveBeenCalledExactlyOnceWith("verify");
  await details.getByRole("button", { name: "Close details" }).click();

  await screen.getByRole("button", { name: "Graph", exact: true }).click();
  const card = await vi.waitFor(() => {
    const node = screen.container.querySelector<HTMLElement>('[data-team-node="build"]');
    expect(node).not.toBeNull();
    return node!;
  });
  await page.elementLocator(card).click();
  await expect.element(details.getByText("Implementation ready")).toBeVisible();
  await expect.element(details.getByText(/API remains stable/)).toBeVisible();

  await screen.getByRole("button", { name: "Timeline", exact: true }).click();
  await expect.element(screen.getByText("Milestones")).toBeVisible();
  await screen.getByRole("button", { name: "Build worker · Attempt 1 · Failed · V1" }).click();
  await expect.element(details.getByText("Earlier build needs a migration")).toBeVisible();
  await expect.element(details.getByText(/Attempt 1 · V1/)).toBeVisible();
  await expect.element(details.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
});
