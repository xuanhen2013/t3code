import { TeamDag, type TaskLedger, type TeamDagNode } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

import { checkWorkerOutputVersion, diffTaskLedgers } from "./teamLedger.ts";

export interface ValidatedTeamDag {
  readonly order: readonly string[];
  readonly dependencies: ReadonlyMap<string, readonly string[]>;
  readonly sourceDependencies: ReadonlyMap<string, readonly string[]>;
}

interface Vertex {
  readonly node: TeamDagNode;
  readonly phase: number;
  readonly dependents: Vertex[];
  remaining: number;
  position: number;
}

const decodeDag = Schema.decodeUnknownSync(TeamDag);

function uniqueRefs(owner: string, refs: readonly string[]) {
  if (new Set(refs).size !== refs.length) throw new Error(`Duplicate reference on ${owner}`);
  return refs;
}

export function validateTeamDag(input: TeamDag): ValidatedTeamDag {
  const { phases } = decodeDag(input);
  if (phases.length === 0) throw new Error("A plan needs at least one phase");
  uniqueRefs(
    "phases",
    phases.map((phase) => phase.id),
  );
  const nodes = new Map<string, Vertex>();
  for (const [index, phase] of phases.entries()) {
    if (!phase.nodes.length) throw new Error(`Empty phase ${phase.id}`);
    for (const node of phase.nodes) {
      if (nodes.has(node.id)) throw new Error(`Duplicate node ${node.id}`);
      nodes.set(node.id, { node, phase: index, dependents: [], remaining: 0, position: -1 });
    }
  }

  const vertex = (id: string) => {
    const entry = nodes.get(id);
    if (!entry) throw new Error(`Unknown dependency ${id}`);
    return entry;
  };
  const dependencies = new Map<string, readonly string[]>();
  for (const entry of nodes.values()) {
    const { node, phase } = entry;
    const refs = new Set(uniqueRefs(node.id, node.dependsOn));
    if (node.kind === "agent" && node.sourceDependsOn) {
      for (const id of uniqueRefs(node.id, node.sourceDependsOn)) refs.add(id);
    }
    if (node.kind === "gate" && node.onFailure) {
      for (const id of uniqueRefs(node.id, node.onFailure.rework)) {
        const target = nodes.get(id);
        if (target?.node.kind !== "agent" || target.phase > phase)
          throw new Error(`Invalid rework target ${id} for ${node.id}`);
      }
    }
    for (const id of refs) {
      const parent = vertex(id);
      if (parent.phase > phase) throw new Error(`Later phase dependency ${id} on ${node.id}`);
      parent.dependents.push(entry);
    }
    dependencies.set(node.id, [...refs]);
    entry.remaining = refs.size;
  }

  // Drain one phase at a time. Sorting each ready batch makes ties independent of input order.
  const order: string[] = [];
  const sourceDependencies = new Map<string, readonly string[]>();
  for (const phase of phases) {
    let ready = phase.nodes.map((node) => node.id).filter((id) => vertex(id).remaining === 0);
    const start = order.length;
    while (ready.length) {
      const next: string[] = [];
      for (const id of ready.sort()) {
        const entry = vertex(id);
        const { node } = entry;
        entry.position = order.length;
        order.push(id);
        // Gates have no checkout of their own. A source edge through a gate inherits its inputs.
        const refs =
          node.kind === "agent" ? (node.sourceDependsOn ?? node.dependsOn) : node.dependsOn;
        const sources = refs.flatMap((ref) =>
          vertex(ref).node.kind === "gate" ? (sourceDependencies.get(ref) ?? []) : [ref],
        );
        sourceDependencies.set(
          id,
          [...new Set(sources)].sort((a, b) => vertex(a).position - vertex(b).position),
        );
        for (const child of entry.dependents) {
          child.remaining--;
          if (child.remaining === 0 && child.phase === entry.phase) next.push(child.node.id);
        }
      }
      ready = next;
    }
    if (order.length - start !== phase.nodes.length)
      throw new Error(`Dependency cycle in phase ${phase.id}`);
  }
  return { order, dependencies, sourceDependencies };
}

export function computeImpactClosure(
  dag: TeamDag,
  changedNodeIds: readonly string[],
): readonly string[] {
  const { order, dependencies } = validateTeamDag(dag);
  const affected = new Set(changedNodeIds);
  for (const id of affected) {
    if (!dependencies.has(id)) throw new Error(`Unknown changed node ${id}`);
  }
  for (const id of order) {
    if (dependencies.get(id)?.some((dependency) => affected.has(dependency))) affected.add(id);
  }
  return order.filter((id) => affected.has(id));
}

export function computeAmendmentImpact(
  dag: TeamDag,
  before: TaskLedger,
  after: TaskLedger,
): readonly string[] {
  const changes = [diffTaskLedgers(before, after)];
  const affected = dag.phases.flatMap((phase) =>
    phase.nodes.flatMap((node) => {
      if (node.kind === "gate") return [];
      const version = checkWorkerOutputVersion({
        basedOnReqVersion: before.reqVersion,
        ledger: after,
        reads: node.reads ?? [],
        changes,
      });
      return version === "stale" ? [node.id] : [];
    }),
  );
  return computeImpactClosure(dag, affected);
}
