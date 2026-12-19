import {
  ProjectId,
  type ThreadId,
  type WaveSummary,
  type WorkbenchGetResult,
} from "@t3tools/contracts";

export const workbenchTime = "2026-11-01T00:00:00.000Z";

export function workbenchSnapshot(
  threadId: ThreadId,
  overrides: Partial<WorkbenchGetResult> = {},
): WorkbenchGetResult {
  return {
    threadId,
    seq: 1,
    spec: {
      id: "spec-1",
      projectId: ProjectId.make("project-1"),
      ownerThreadId: threadId,
      title: "Feature plan",
      specRevision: 2,
      blocks: [
        {
          kind: "goal",
          blockId: "goal-1",
          blockVersion: 2,
          content: "Ship the feature safely",
          lockedByHuman: false,
          order: 0,
          createdAt: workbenchTime,
          updatedAt: workbenchTime,
        },
      ],
    },
    proposals: [],
    waves: [],
    attempts: [],
    actions: [],
    ...overrides,
  };
}

export function workbenchWave(
  threadId: ThreadId,
  overrides: Partial<WaveSummary> = {},
): WaveSummary {
  return {
    id: "wave-1",
    specId: "spec-1",
    parentThreadId: threadId,
    kind: "council",
    intent: "Review the approach",
    target: { kind: "spec" },
    artifactIds: [],
    status: "running",
    waitReasons: [],
    publishOutcome: "none",
    revision: 1,
    round: 1,
    budget: { maxAttempts: 3, maxRounds: 2, timeoutMs: 60_000 },
    createdAt: workbenchTime,
    updatedAt: workbenchTime,
    ...overrides,
  };
}
