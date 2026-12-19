import { expect, it } from "@effect/vitest";
import {
  MessageId,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  type BuildRun,
  type OrchestrationV2Command,
  type OrchestrationV2ThreadShell,
  type TeamDagNode,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import * as McpToolAccessTestkit from "../mcp/McpToolAccess.testkit.ts";
import {
  DispatchModeLimit,
  type DispatchModeLimitValue,
} from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TeamAgentRunner from "./TeamAgentRunner.ts";
import type { Worker } from "./WorkerContext.ts";

const projectId = ProjectId.make("project:team-worker");
const parent = ThreadId.make("thread:team-parent");
const model = { instanceId: ProviderInstanceId.make("codex"), model: "test-model" };
const run: BuildRun = {
  teamId: "team-a",
  parentThreadId: parent,
  projectId,
  status: "running",
  reqVersion: 1,
  createdAt: "2026-11-01T00:00:00.000Z",
  completedAt: null,
  pendingActions: [],
  nodeStates: {},
  integration: null,
};
const worker: Worker = {
  nodeId: "implement",
  attempt: 1,
  threadId: TeamAgentRunner.workerId(run.teamId, "implement", 1),
  runId: null,
  cwd: "/tmp/team-test/worker",
  baseHeadSha: "base",
  model,
  runtimeMode: "approval-required",
  interactionMode: "plan",
  profile: {
    enabled: true,
    primary: model,
    fallbacks: [],
    workspace: "isolated",
    writePolicy: "reject-changes",
    allowedPaths: ["src/**"],
    tools: { browser: false, device: false, delegate: false },
    instructions: "Follow the project guide.",
  },
  fallback: 0,
  isolated: true,
  resolver: false,
  bases: ["base"],
};
const node = {
  id: worker.nodeId,
  kind: "agent",
  title: "Implement",
  capability: "coder",
  task: "Inspect the checkout.",
  isolation: "worktree",
  dependsOn: [],
  allowedPathsOverride: ["src/public/**"],
} satisfies Extract<TeamDagNode, { kind: "agent" }>;

const shell = (): OrchestrationV2ThreadShell => ({
  ...McpToolAccessTestkit.liveThreadShell(worker.threadId),
  projectId,
  worktreePath: worker.cwd,
  lineage: {
    rootThreadId: parent,
    parentThreadId: parent,
    relationshipToParent: null,
    workbenchWorker: true,
  },
  activityRunStatus: null,
});

const makeHarness = () => {
  const state: {
    shell: OrchestrationV2ThreadShell | null;
    recorded: boolean;
    launchCreatesTurn: boolean;
    recordsRead: number;
    launches: Array<{
      input: ThreadLaunch.ThreadLaunchInput;
      limit: DispatchModeLimitValue | undefined;
    }>;
    dispatched: OrchestrationV2Command[];
  } = {
    shell: null,
    recorded: false,
    launchCreatesTurn: true,
    recordsRead: 0,
    launches: [],
    dispatched: [],
  };
  const messageId = MessageId.make(`${worker.threadId}/launch`);
  const previousRun = RunId.make("run:existing-worker");
  const newRun = RunId.make("run:new-worker");
  const threads = {
    getThreadShell: () => Effect.sync(() => state.shell),
    getThreadRecords: () =>
      Effect.sync(() => {
        state.recordsRead++;
        return { runs: state.recorded ? [{ id: previousRun, userMessageId: messageId }] : [] };
      }),
    dispatch: (command: OrchestrationV2Command) =>
      Effect.sync(() => {
        state.dispatched.push(command);
      }),
  } as unknown as ThreadManagement.ThreadManagementService["Service"];
  const launches = {
    launch: (input: ThreadLaunch.ThreadLaunchInput) =>
      Effect.gen(function* () {
        const limit = yield* DispatchModeLimit;
        state.launches.push({ input, limit });
        return {
          projection: {
            runs: state.launchCreatesTurn ? [{ id: newRun, userMessageId: messageId }] : [],
          },
        };
      }),
  } as unknown as ThreadLaunch.ThreadLaunchService["Service"];
  const make = TeamAgentRunner.make.pipe(
    Effect.provideService(ThreadManagement.ThreadManagementService, threads),
    Effect.provideService(ThreadLaunch.ThreadLaunchService, launches),
  );
  return { state, make, previousRun, newRun };
};

it.effect("launches a uniquely identified worker with its checkout and restricted modes", () =>
  Effect.gen(function* () {
    const fixture = makeHarness();
    const runner = yield* fixture.make;
    expect(worker.threadId).toBe(TeamAgentRunner.workerId("team-a", "implement", 1));
    expect(worker.threadId).not.toBe(TeamAgentRunner.workerId("team-a", "implement", 2));
    expect(worker.threadId).not.toBe(TeamAgentRunner.workerId("team-b", "implement", 1));
    expect(yield* runner.launch(run, node, worker)).toBe(fixture.newRun);
    expect(fixture.state.launches).toHaveLength(1);
    const launched = fixture.state.launches[0]!;
    expect(launched.limit).toMatchObject({
      runtimeMode: "approval-required",
      interactionMode: "plan",
    });
    expect(launched.input).toMatchObject({
      threadId: worker.threadId,
      projectId,
      workbenchCoordinatorId: parent,
      createdBy: "system",
      creationSource: "server",
      runtimeMode: "approval-required",
      interactionMode: "plan",
      workspaceStrategy: { type: "existing_worktree", worktreePath: worker.cwd },
      initialMessage: {
        messageId: MessageId.make(`${worker.threadId}/launch`),
        outputSchema: {
          properties: expect.objectContaining({
            status: expect.anything(),
            summary: expect.anything(),
          }),
        },
      },
    });
    expect(launched.input.initialMessage?.text).toContain("Do not edit files.");
    expect(launched.input.initialMessage?.text).toContain('Allowed paths: ["src/**"]');
    expect(launched.input.initialMessage?.text).toContain(
      'Further restrict edits to ["src/public/**"]',
    );
    fixture.state.launchCreatesTurn = false;
    expect(yield* runner.launch(run, node, worker).pipe(Effect.flip)).toMatchObject({
      code: "invalid_state",
    });
  }),
);

it.effect("reuses only the matching worker turn and rejects a forged worker identity", () =>
  Effect.gen(function* () {
    const fixture = makeHarness();
    const runner = yield* fixture.make;
    const valid = shell();
    const forgeries: OrchestrationV2ThreadShell[] = [
      { ...valid, lineage: { ...valid.lineage, workbenchWorker: false } },
      { ...valid, lineage: { ...valid.lineage, parentThreadId: ThreadId.make("thread:other") } },
      { ...valid, projectId: ProjectId.make("project:other") },
      { ...valid, worktreePath: "/tmp/team-test/other" },
    ];
    fixture.state.recorded = true;
    for (const forged of forgeries) {
      fixture.state.shell = forged;
      expect(yield* runner.launch(run, node, worker).pipe(Effect.flip)).toMatchObject({
        code: "invalid_state",
        message: "Team worker identity mismatch.",
      });
    }
    expect(fixture.state.recordsRead).toBe(0);
    expect(fixture.state.launches).toEqual([]);
    fixture.state.shell = valid;
    expect(yield* runner.launch(run, node, worker)).toBe(fixture.previousRun);
    expect(fixture.state.recordsRead).toBe(1);
    expect(fixture.state.launches).toEqual([]);
  }),
);

it.effect("does not archive another thread or interrupt an active worker of a running team", () =>
  Effect.gen(function* () {
    const fixture = makeHarness();
    const runner = yield* fixture.make;
    const valid = shell();
    fixture.state.shell = {
      ...valid,
      lineage: { ...valid.lineage, parentThreadId: ThreadId.make("thread:other") },
    };
    expect(yield* runner.archive(run, worker)).toBe(false);
    fixture.state.shell = { ...valid, activityRunStatus: "running" };
    expect(yield* runner.archive(run, worker)).toBe(false);
    expect(fixture.state.dispatched).toEqual([]);
    expect(yield* runner.archive({ ...run, status: "cancelled" }, worker)).toBe(false);
    expect(fixture.state.dispatched).toMatchObject([
      { type: "thread.stop", threadId: worker.threadId, stopDelegatedTasks: true },
    ]);
    fixture.state.shell = valid;
    expect(yield* runner.archive(run, worker)).toBe(true);
    expect(fixture.state.dispatched[1]).toMatchObject({
      type: "thread.archive",
      threadId: worker.threadId,
    });
  }),
);
