import {
  TeamRpcError,
  type TeamRunChanges,
  type TeamAttemptRecord,
  type TeamIntegrationState,
  type TeamPublishOutcome,
  type TeamSnapshot,
  type TeamCommand,
  type TaskLedger,
  type TeamDag,
  type TeamDagNode,
  type TeamWorkerOutput,
  type TeamNodeState,
} from "@t3tools/contracts";
import {
  computeAmendmentImpact,
  computeImpactClosure,
  validateTeamDag,
} from "@t3tools/shared/teamGraph";
import { checkWorkerOutputVersion } from "@t3tools/shared/teamLedger";
import { safeId } from "./TeamGitSnapshot.ts";
import type { TeamEffect } from "./TeamStore.ts";
import { canRework, parseGateScript } from "./TeamGateRunner.ts";

export const nodesOf = (dag: TeamDag) => dag.phases.flatMap((phase) => phase.nodes);
export const invalid = (message: string) => new TeamRpcError({ code: "invalid_request", message });
export const pending = (version: number, prior?: TeamNodeState): TeamNodeState => ({
  status: "pending",
  childThreadId: null,
  resolvedModel: null,
  basedOnReqVersion: version,
  stale: false,
  attempt: prior?.attempt ?? 0,
  reworkCount: prior?.reworkCount ?? 0,
  startedAt: null,
  completedAt: null,
});

export function publishOutcome(integration: TeamIntegrationState | null): TeamPublishOutcome {
  if (!integration) return "none";
  if (integration.conflictedFiles.length) return "conflict";
  const changes =
    integration.repositories?.filter(
      (repo) => repo.integratedSha !== null && repo.integratedSha !== repo.baseHeadSha,
    ) ?? [];
  if (changes.some((repo) => repo.published))
    return changes.every((repo) => repo.published) ? "published" : "partial";
  return integration.patchArtifactId ? "patch_kept" : "none";
}

export type Attempt = Omit<TeamAttemptRecord, "attemptSeq">;

export function completedAttempts(
  run: TeamSnapshot,
  changes: TeamRunChanges,
  at: string,
  reason?: string,
) {
  const attempts: Attempt[] = [];
  for (const [nodeId, next] of Object.entries(changes.nodeStates ?? {})) {
    const previous = run.nodeStates[nodeId];
    let state = next;
    let cause = reason;
    // Fallback, stale output and automatic gate rework can bypass a visible terminal state.
    if (
      !next ||
      next.status === "pending" ||
      (next.status === "running" && previous && next.attempt > previous.attempt)
    ) {
      if (!previous || previous.status === "pending") continue;
      state = previous;
      if (previous.status === "running") {
        const exit = previous.gate?.exitCode;
        if (nodeId === "resolver" && !next) {
          state = { ...previous, status: "succeeded" };
        } else if (exit !== undefined) {
          state = { ...previous, status: exit === 0 ? "succeeded" : "failed" };
          if (previous.stale) cause = "stale";
        } else if (next?.status === "running") {
          state = { ...previous, status: "failed" };
          cause = "model_fallback";
        } else {
          state = { ...previous, status: "blocked" };
          cause = "stale";
        }
      }
    } else if (previous?.status === state?.status && previous?.attempt === next.attempt) {
      continue;
    }
    if (!state || !state.attempt || state.status === "pending" || state.status === "running")
      continue;
    if (state.status === "blocked" && changes.status === "paused_conflict")
      cause = "merge_conflict";
    if (state.status === "cancelled" && previous?.status === "pending") continue;
    attempts.push({
      nodeId,
      attempt: state.attempt,
      status: state.status,
      reqVersion: state.basedOnReqVersion,
      childThreadId: state.childThreadId,
      resolvedModel: state.resolvedModel,
      startedAt: state.startedAt,
      completedAt: state.completedAt ?? at,
      reworkCount: state.reworkCount,
      reason:
        cause ??
        (state.status === "succeeded"
          ? null
          : state.stale
            ? "stale"
            : state.gate?.exitCode !== undefined
              ? "exit " + state.gate.exitCode
              : (state.output?.summary ?? state.status)),
    });
  }
  return attempts;
}

export function planStates(
  dag: TeamDag,
  version: number,
  scripts: Readonly<Record<string, string>>,
) {
  validateTeamDag(dag);
  const nodes = nodesOf(dag);
  const agents = new Set(nodes.filter((node) => node.kind === "agent").map((node) => node.id));
  return Object.fromEntries(
    nodes.map((node) => {
      if (
        !safeId(node.id) ||
        ["__proto__", "constructor", "prototype", "integration", "resolver"].includes(node.id)
      )
        throw invalid("Node IDs must be safe identifiers.");
      if (node.kind === "gate") {
        if (Boolean(node.command) === Boolean(node.gateId))
          throw invalid("Each gate needs one command or one project script ID.");
        if (
          node.gateId &&
          (!Object.hasOwn(scripts, node.gateId) || !parseGateScript(scripts[node.gateId]))
        )
          throw invalid(
            "Unknown or unsupported gateId. Choose a script from t3_team_read.gateIds or provide an executable and arguments.",
          );
        if (node.command?.cwd === "worktree" && !node.dependsOn.some((id) => agents.has(id)))
          throw invalid("A worktree gate requires an agent node in dependsOn.");
      }
      return [node.id, pending(version)];
    }),
  );
}

export function changeIntent(command: Extract<TeamCommand, { type: "change" }>) {
  if (command.intent !== "auto") return command.intent;
  const text = command.text.trim();
  if (
    /^((can|could|would|will) you )?(please |请)?(add|remove|change|update|replace|fix|implement|改|新增|删除|添加|修复)/i.test(
      text,
    )
  )
    return "update";
  return /[?？]$|^(how|why|what|when|where|who|which|is|are|does|can you explain|status\b|进度|为什么|如何|现在|什么)/i.test(
    text,
  )
    ? "question"
    : "update";
}

export function amendRun(
  run: TeamSnapshot,
  ledger: TaskLedger,
  scripts: Readonly<Record<string, string>>,
  dag = run.dag,
) {
  if (ledger.reqVersion !== run.reqVersion + 1)
    throw invalid("An amendment must advance exactly one requirement version.");
  const states: Record<string, TeamNodeState | null> = planStates(dag, ledger.reqVersion, scripts);
  const old = new Map(nodesOf(run.dag).map((n) => [n.id, n]));
  const changed = new Set(computeAmendmentImpact(dag, run.ledger, ledger));
  for (const node of nodesOf(dag)) {
    const prior = old.get(node.id);
    if (JSON.stringify(node) !== JSON.stringify(prior)) changed.add(node.id);
    if (
      run.nodeStates[node.id]?.status === "running" &&
      (node.kind !== prior?.kind ||
        (node.kind === "agent" &&
          prior.kind === "agent" &&
          (node.capability !== prior.capability ||
            node.isolation !== prior.isolation ||
            JSON.stringify(node.allowedPathsOverride) !==
              JSON.stringify(prior.allowedPathsOverride))))
    )
      throw invalid("Finish an active worker before changing its permissions.");
  }
  const impacted = new Set(computeImpactClosure(dag, [...changed]));
  const effects: TeamEffect[] = [];
  for (const [nodeId, state] of Object.entries(run.nodeStates)) {
    if (!Object.hasOwn(states, nodeId)) {
      if (state.status === "running" || state.attempt > 0)
        throw invalid("A started node cannot be removed.");
      states[nodeId] = null;
    } else if (!impacted.has(nodeId)) states[nodeId] = state;
    else if (state.status === "running") {
      states[nodeId] = { ...state, stale: true };
      if (state.childThreadId)
        effects.push({
          kind: "steer",
          effectId: `steer/${nodeId}/${state.attempt}/${ledger.reqVersion}`,
          payload: { nodeId, attempt: state.attempt, threadId: state.childThreadId },
        });
    } else states[nodeId] = { ...pending(ledger.reqVersion, state), stale: state.attempt > 0 };
  }
  const changes: TeamRunChanges = {
    dag,
    ledger,
    nodeStates: states,
    pendingActions: [],
    status: run.status === "paused" ? "paused" : "running",
  };
  return { changes, effects };
}

export function workerVersion(
  run: TeamSnapshot,
  nodeId: string,
  output: TeamWorkerOutput,
  history: readonly { reqVersion: number; changedKeys: readonly string[] }[],
) {
  const node = nodesOf(run.dag).find((item) => item.id === nodeId);
  if (
    !node ||
    node.kind !== "agent" ||
    (run.nodeStates[nodeId]?.stale && output.basedOnReqVersion !== run.reqVersion)
  )
    return "stale";
  return checkWorkerOutputVersion({
    basedOnReqVersion: output.basedOnReqVersion,
    ledger: run.ledger,
    reads: node.reads ?? [],
    changes: history,
  });
}

export const MAX_WORKERS = 4;

export function readyNodes(run: TeamSnapshot) {
  const graph = validateTeamDag(run.dag);
  const byId = new Map(nodesOf(run.dag).map((node) => [node.id, node]));
  const states = run.nodeStates;
  const completed = (id: string) => states[id]?.status === "succeeded" && !states[id]?.stale;
  const phase = run.dag.phases.find((p) => p.nodes.some((n) => !completed(n.id)));
  const active = Object.values(states).filter((s) => s.status === "running").length;
  const ready: TeamDagNode[] = [];
  for (const id of graph.order) {
    const node = byId.get(id);
    if (!node || !phase?.nodes.includes(node) || completed(id)) continue;
    // A gate observes the whole preceding integration prefix. Later writers cannot run past it.
    if (node.kind === "gate") {
      if (
        active === 0 &&
        !ready.length &&
        states[id]?.status === "pending" &&
        graph.dependencies.get(id)?.every(completed)
      )
        ready.push(node);
      break;
    }
    if (
      states[id]?.status === "pending" &&
      graph.dependencies.get(id)?.every(completed) &&
      graph.sourceDependencies.get(id)?.every(completed) &&
      active < MAX_WORKERS
    )
      ready.push(node);
  }
  return ready;
}

export function rework(
  run: TeamSnapshot,
  gate: Extract<TeamDagNode, { kind: "gate" }>,
  failed: TeamNodeState,
): TeamRunChanges {
  const rule = gate.onFailure;
  if (!rule || !rule.rework.length || !canRework(failed.reworkCount, rule.maxReworks))
    return { status: "paused", nodeStates: { [gate.id]: failed } };
  const changed = computeImpactClosure(run.dag, [...rule.rework, gate.id]);
  const states: Record<string, TeamNodeState> = {};
  for (const id of changed) {
    const previous = id === gate.id ? failed : run.nodeStates[id];
    const node = nodesOf(run.dag).find((n) => n.id === id);
    if (
      !previous ||
      previous.status === "running" ||
      (node?.kind === "agent" && !canRework(previous.reworkCount, node.maxReworks))
    )
      return { status: "paused", nodeStates: { [gate.id]: failed } };
    states[id] = {
      ...pending(run.reqVersion, previous),
      reworkCount: previous.reworkCount + 1,
      stale: true,
    };
  }
  return { status: "running", nodeStates: states };
}
