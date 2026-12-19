import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type ArenaState,
  type AttemptSummary,
  type BuildState,
  type Candidate,
  type WaveSummary,
  type WorkbenchGetResult,
} from "@t3tools/contracts";

export const workbenchTime = "2026-11-01T00:00:00.000Z";

export function workbenchArenaState(overrides: Partial<ArenaState> = {}): ArenaState {
  const baseSha = "a".repeat(40);
  const models = [
    { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
    { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.3-codex" },
  ];
  const candidates: Candidate[] = models.map((_, index) => ({
    id: `arena-candidate-${index + 1}`,
    waveId: "wave-1",
    attemptId: `arena-attempt-${index + 1}`,
    repositories: [
      {
        repoId: "repo-1",
        baseSha,
        sealedSha: ["b", "c", "d"][index]!.repeat(40),
        ref: `refs/workbench/arena-${index + 1}`,
      },
    ],
    diffStats: { filesChanged: index + 1, additions: 10 + index, deletions: index },
    patchArtifactId: `arena-diff-${index + 1}`,
  }));
  return {
    baseSha,
    frozenInputSha: baseSha,
    participants: models.map((model, index) => ({
      slotId: `slot-${index + 1}`,
      model,
      candidateId: candidates[index]!.id,
      gate: {
        command: { executable: "npm", args: ["test"] },
        status: "passed",
        sha: candidates[index]!.repositories[0]!.sealedSha,
        artifactId: `arena-gate-${index + 1}`,
        outputBytes: 19,
        exitCode: 0,
      },
      summary: `Candidate ${index + 1} summary`,
    })),
    candidates,
    ...overrides,
  };
}

export function workbenchArenaAttempts(): AttemptSummary[] {
  return workbenchArenaState().participants.map(({ slotId, model }, index) => ({
    id: `arena-attempt-${index + 1}`,
    waveId: "wave-1",
    slotId,
    model,
    candidateId: `arena-candidate-${index + 1}`,
    generation: 1,
    round: 1,
    stage: "slice",
    status: "succeeded",
    readOnly: "isolated",
    childThreadId: ThreadId.make(`arena-thread-${index + 1}`),
    worktreePath: `/project/worktrees/${slotId}`,
    baseSha: "a".repeat(40),
    startedAt: workbenchTime,
    completedAt: "2026-11-01T00:00:30.000Z",
  }));
}

export function workbenchBuildState(overrides: Partial<BuildState> = {}): BuildState {
  const execute = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const challenge = { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" };
  const baseSha = "a".repeat(40);
  const sealedSha = "b".repeat(40);
  return {
    slices: [
      { id: "slice-api", title: "Implement API", dependsOn: [], model: execute },
      { id: "slice-ui", title: "Build interface", dependsOn: ["slice-api"], model: execute },
    ],
    challenge,
    candidates: [
      {
        id: "candidate-1",
        waveId: "wave-1",
        attemptId: "compose-1",
        repositories: [{ repoId: "repo-1", baseSha, sealedSha, ref: "refs/workbench/candidate" }],
        diffStats: { filesChanged: 2, additions: 14, deletions: 3 },
        patchArtifactId: "candidate-diff-1",
      },
    ],
    candidateId: "candidate-1",
    gate: {
      command: { executable: "npm", args: ["test", "--", "auth"] },
      status: "approval",
      cwd: "/project",
      sha: sealedSha,
      artifactId: "gate-output-1",
      outputBytes: "Tests passed\n".length,
      digest: "c".repeat(64),
    },
    audit: { sha: sealedSha, artifactId: "audit-1", blocking: 1 },
    fixRound: 1,
    maxAutoFixRounds: 2,
    ...overrides,
  };
}

export function workbenchBuildAttempts(): AttemptSummary[] {
  const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
  const common = {
    waveId: "wave-1",
    generation: 1,
    round: 1,
    status: "succeeded" as const,
    startedAt: workbenchTime,
    completedAt: "2026-11-01T00:00:30.000Z",
  };
  return [
    ...["slice-api", "slice-ui"].map((id) => ({
      ...common,
      id: `attempt-${id}`,
      slotId: id,
      model,
      stage: "slice" as const,
      readOnly: "isolated" as const,
      childThreadId: ThreadId.make(`thread-${id}`),
      worktreePath: `/project/worktrees/${id}`,
      baseSha: "a".repeat(40),
    })),
    {
      ...common,
      id: "compose-1",
      slotId: "@compose",
      stage: "compose",
      readOnly: "isolated",
      candidateId: "candidate-1",
    },
    {
      ...common,
      id: "audit-attempt-1",
      slotId: "@audit",
      stage: "audit",
      readOnly: "claude_tools",
      model: { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
      resultRef: "audit-1",
    },
  ];
}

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
