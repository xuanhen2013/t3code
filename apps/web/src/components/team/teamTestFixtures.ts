import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  type TeamNodeState,
  type TeamProposal,
  type TeamRunSummary,
  type TeamSnapshot,
} from "@t3tools/contracts";

export const environmentId = EnvironmentId.make("team-test-environment");
export const parentThreadId = ThreadId.make("team-parent");
export const workerThreadId = ThreadId.make("team-worker");
export const projectId = ProjectId.make("team-project");
export const createdAt = "2026-11-01T00:00:00.000Z";

export function teamNode(overrides: Partial<TeamNodeState> = {}): TeamNodeState {
  return {
    status: "pending",
    childThreadId: null,
    resolvedModel: null,
    basedOnReqVersion: 1,
    stale: false,
    attempt: 0,
    reworkCount: 0,
    startedAt: null,
    completedAt: null,
    ...overrides,
  };
}

export function teamRun(overrides: Partial<TeamSnapshot> = {}): TeamSnapshot {
  return {
    teamId: "team-1",
    parentThreadId,
    projectId,
    afterTurnItemId: null,
    anchorRunId: null,
    createdAt,
    completedAt: null,
    reqVersion: 1,
    revision: 3,
    seq: 4,
    status: "running",
    ledger: {
      reqVersion: 1,
      goal: "Deliver the feature",
      constraints: {},
      contracts: {},
      facts: {},
      stepArtifacts: {},
      amendments: [],
    },
    dag: { phases: [] },
    nodeStates: {},
    pendingWorkerRequests: [],
    pendingActions: [],
    integration: null,
    ...overrides,
  };
}

export function teamProposal(overrides: Partial<TeamProposal> = {}): TeamProposal {
  return {
    proposalId: "proposal-1",
    parentThreadId,
    afterTurnItemId: null,
    anchorRunId: null,
    createdAt,
    status: "pending",
    goal: "Deliver the feature",
    reason: "Parallel work helps",
    suggestedCapabilities: [],
    estimatedPhases: 2,
    ...overrides,
  };
}

export function teamSummary(overrides: Partial<TeamRunSummary> = {}): TeamRunSummary {
  return {
    teamId: "team-1",
    parentThreadId,
    projectId,
    afterTurnItemId: null,
    anchorRunId: null,
    createdAt,
    completedAt: "2026-11-01T01:00:00.000Z",
    reqVersion: 1,
    revision: 3,
    seq: 4,
    status: "completed",
    goal: "Deliver the feature",
    ...overrides,
  };
}
