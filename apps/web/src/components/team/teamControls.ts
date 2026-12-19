import type { EnvironmentId, TeamCommand, TeamSnapshot, ThreadId } from "@t3tools/contracts";

export interface TeamControls {
  readonly environmentId: EnvironmentId;
  readonly run: TeamSnapshot;
  readonly canOperate: boolean;
  readonly onOpenWorker: (id: ThreadId) => void;
  readonly onCommand: (command: TeamCommand) => void;
}

export function exhaustedNodes(run: TeamSnapshot) {
  return run.status !== "paused"
    ? []
    : run.dag.phases.flatMap((phase) =>
        phase.nodes.filter((node) => {
          const state = run.nodeStates[node.id];
          if (!state || (state.status !== "failed" && state.status !== "blocked")) return false;
          const max = node.kind === "gate" ? node.onFailure?.maxReworks : (node.maxReworks ?? 2);
          return max !== undefined && state.reworkCount >= max;
        }),
      );
}
export function currentPhase(run: TeamSnapshot) {
  const phases = run.dag.phases;
  const index = phases.findIndex((phase) =>
    phase.nodes.some((node) => {
      const state = run.nodeStates[node.id];
      return !state || (state.status !== "succeeded" && state.status !== "skipped");
    }),
  );
  return index === -1 ? phases.length : index;
}
