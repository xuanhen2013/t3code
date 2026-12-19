import type { EffectiveCapabilityProfile } from "@t3tools/client-runtime/team";
import {
  type EnvironmentId,
  type ServerProvider,
  type TeamDagNode,
  type TeamRunHistory,
  type TeamSnapshot,
} from "@t3tools/contracts";
import { create } from "zustand";
import type { TeamControls } from "../teamControls";

export type Lens = "stage" | "graph" | "timeline";
type Session = {
  activeLens: Lens;
  selectedNodeId: string | null;
  selectedAttempt: number | null;
  hoveredMemoryKey: string | null;
  hoveredNodeId: string | null;
};
const initial: Session = {
  activeLens: "stage",
  selectedNodeId: null,
  selectedAttempt: null,
  hoveredMemoryKey: null,
  hoveredNodeId: null,
};
const useSessions = create<Record<string, Session>>(() => ({}));

export function useStudioState(environmentId: EnvironmentId, run: TeamSnapshot) {
  const key = JSON.stringify([environmentId, run.parentThreadId, run.teamId]);
  const session = useSessions((state) => state[key] ?? initial);
  const patch = (change: Partial<Session>) =>
    useSessions.setState((state) => ({ [key]: { ...(state[key] ?? initial), ...change } }));
  return {
    ...session,
    select: (selectedNodeId: string | null, attempt?: number) =>
      patch({ selectedNodeId, selectedAttempt: attempt ?? null }),
    switchLens: (activeLens: Lens) =>
      patch({ activeLens, hoveredNodeId: null, hoveredMemoryKey: null }),
    hoverMemory: (hoveredMemoryKey: string | null) => patch({ hoveredMemoryKey }),
    hoverNode: (hoveredNodeId: string | null) => patch({ hoveredNodeId }),
    clearHover: () => patch({ hoveredNodeId: null, hoveredMemoryKey: null }),
  };
}

export const sections = ["constraints", "contracts", "facts", "stepArtifacts"] as const;

function declaresRead(node: TeamDagNode, key: string) {
  return (
    node.kind === "agent" &&
    node.reads?.some(
      (read) =>
        read === "*" ||
        read === key ||
        key.startsWith(read.replace(/\.\*$/, "") + ".") ||
        key.slice(key.indexOf(".") + 1) === read,
    )
  );
}

export function ledgerEntries(run: TeamSnapshot, nodes: readonly TeamDagNode[]) {
  const facts = new Map<string, string[]>();
  for (const node of nodes) {
    const state = run.nodeStates[node.id];
    if (state?.status !== "succeeded") continue;
    for (const [name, value] of Object.entries(state.output?.facts ?? {})) {
      if (run.ledger.facts[name] === value) facts.set(name, [...(facts.get(name) ?? []), node.id]);
    }
  }
  return sections.flatMap((section) =>
    Object.entries(run.ledger[section]).flatMap(([name, value]) => {
      if (typeof value !== "string" && !value.length) return [];
      const key = section + "." + name;
      const producers =
        section === "facts" ? (facts.get(name) ?? []) : section === "stepArtifacts" ? [name] : [];
      return [
        {
          section,
          name,
          key,
          count: typeof value === "string" ? 1 : value.length,
          value: typeof value === "string" ? value : value.join("\n"),
          producers,
          readers: nodes.filter((node) => declaresRead(node, key)).map((node) => node.id),
        },
      ];
    }),
  );
}
export type Studio = {
  controls: TeamControls;
  ui: ReturnType<typeof useStudioState>;
  nodes: readonly TeamDagNode[];
  memory: ReturnType<typeof ledgerEntries>;
  providers: readonly ServerProvider[];
  profiles: Readonly<Record<string, EffectiveCapabilityProfile>>;
  labels: Readonly<Record<string, string | undefined>>;
  records: TeamRunHistory | null | undefined;
};

export function isNodeIsolated(
  studio: Studio,
  node: TeamDagNode,
  checkoutCwd?: string | null,
): boolean {
  if (node.kind !== "agent") return false;
  if (checkoutCwd) return true;
  const { run } = studio.controls;
  if (run.integration === null && run.status !== "planning") return false;
  return (
    node.isolation === "worktree" ||
    studio.profiles[node.capability]?.workspace === "isolated" ||
    Boolean(node.allowedPathsOverride?.length)
  );
}

export function nodeLink({ memory, ui }: Studio, id: string) {
  const item = memory.find((entry) => entry.key === ui.hoveredMemoryKey);
  return item?.producers.includes(id)
    ? "producer"
    : item?.readers.includes(id)
      ? "reader"
      : undefined;
}
export function nodeInteraction(studio: Studio, id: string) {
  const { ui } = studio;
  return {
    "data-team-node": id,
    "data-memory-link": nodeLink(studio, id),
    "aria-pressed": id === ui.selectedNodeId,
    onMouseEnter: () => ui.hoverNode(id),
    onMouseLeave: () => ui.hoverNode(null),
    onFocus: () => ui.hoverNode(id),
    onBlur: () => ui.hoverNode(null),
    onClick: () => ui.select(id),
  };
}
export const linkRing =
  "data-[memory-link=producer]:ring-2 data-[memory-link=producer]:ring-success data-[memory-link=reader]:ring-2 data-[memory-link=reader]:ring-info";
