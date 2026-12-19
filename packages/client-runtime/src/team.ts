import type {
  TeamFrame,
  TeamReadArtifactResult,
  TeamRunStatus,
  TeamRunSummary,
  TeamSnapshot,
  TeamThreadState,
} from "@t3tools/contracts";

export {
  resolveEffectiveCapabilityProfiles,
  STOCK_CAPABILITY_PROFILES,
} from "@t3tools/shared/teamCapabilities";
export type { EffectiveCapabilityProfile } from "@t3tools/shared/teamCapabilities";

export interface TeamProjection {
  readonly seq: number;
  readonly state: TeamThreadState;
}

export function isTeamTerminal(status: TeamRunStatus) {
  return status === "completed" || status === "cancelled" || status === "failed";
}

function summarize(run: TeamSnapshot): TeamRunSummary {
  const {
    teamId,
    parentThreadId,
    projectId,
    status,
    reqVersion,
    revision,
    seq,
    createdAt,
    completedAt,
    afterTurnItemId,
    anchorRunId,
    ledger,
  } = run;
  return {
    teamId,
    parentThreadId,
    projectId,
    status,
    reqVersion,
    revision,
    seq,
    createdAt,
    completedAt,
    afterTurnItemId,
    anchorRunId,
    goal: ledger.goal,
    ...(run.publishOutcome ? { publishOutcome: run.publishOutcome } : {}),
  };
}

/** A missing base or a discontinuous cursor requires a fresh thread snapshot. */
export function foldTeamFrame(
  current: TeamProjection | null,
  frame: TeamFrame,
): TeamProjection | null {
  if (frame.type === "index") return current;
  if (frame.type !== "delta") {
    return current && current.seq > frame.seq ? current : { seq: frame.seq, state: frame.state };
  }
  const { event } = frame;
  if (!current) return null;
  if (event.seq <= current.seq) return current;
  if (event.seq !== current.seq + 1) return null;
  const { seq } = event;
  const { state } = current;
  if (event.type === "proposal") {
    const proposals = state.proposals.slice();
    const index = proposals.findIndex((item) => item.proposalId === event.proposal.proposalId);
    if (index === -1) proposals.unshift(event.proposal);
    else proposals[index] = event.proposal;
    return { seq, state: { ...state, proposals } };
  }
  if (event.type === "started") return { seq, state: { ...state, activeRun: event.snapshot } };
  const run = state.activeRun;
  if (!run || run.teamId !== event.teamId || run.parentThreadId !== event.parentThreadId)
    return null;
  const { nodeStates: edits, ...changes } = event.changes;
  let nodeStates = run.nodeStates;
  if (edits) {
    const next = new Map(Object.entries(nodeStates));
    for (const [id, node] of Object.entries(edits)) {
      if (node === null) next.delete(id);
      else next.set(id, node);
    }
    nodeStates = Object.fromEntries(next);
  }
  const activeRun = {
    ...run,
    ...changes,
    nodeStates,
    seq,
    revision: event.revision,
    reqVersion: event.reqVersion,
    status: event.status,
  };
  if (!isTeamTerminal(activeRun.status)) return { seq, state: { ...state, activeRun } };
  return {
    seq,
    state: {
      proposals: state.proposals,
      archivedRuns: [
        summarize(activeRun),
        ...state.archivedRuns.filter((item) => item.teamId !== activeRun.teamId),
      ],
    },
  };
}

export interface TeamArtifactLog {
  readonly text: string;
  readonly nextByteOffset: number;
}

export function appendTeamArtifact(
  log: TeamArtifactLog,
  page: TeamReadArtifactResult,
): TeamArtifactLog {
  if (log.nextByteOffset !== page.byteOffset || page.nextByteOffset <= page.byteOffset) return log;
  return { text: log.text + page.text, nextByteOffset: page.nextByteOffset };
}
