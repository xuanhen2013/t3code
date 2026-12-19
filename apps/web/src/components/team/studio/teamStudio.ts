import {
  type EnvironmentId,
  type ServerProvider,
  type TeamDagNode,
  type TeamRunHistory,
  type BuildRun,
  type ThreadId,
} from "@t3tools/contracts";
import { create } from "zustand";
export interface TeamControls {
  readonly environmentId: EnvironmentId;
  readonly run: BuildRun;
  readonly canOperate: boolean;
  readonly onOpenWorker: (id: ThreadId) => void;
  readonly onRetry: (nodeId: string) => void;
}
export const isTeamTerminal = (status: BuildRun["status"]) =>
  status === "completed" || status === "failed" || status === "cancelled";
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

export function useStudioState(environmentId: EnvironmentId, run: BuildRun) {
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

export type Studio = {
  build?: import("@t3tools/contracts").BuildState;
  controls: TeamControls;
  ui: ReturnType<typeof useStudioState>;
  nodes: readonly TeamDagNode[];
  memory: readonly {
    key: string;
    value: string;
    producers: readonly string[];
    readers: readonly string[];
  }[];
  providers: readonly ServerProvider[];
  profiles: Readonly<Record<string, { workspace: "isolated" | "shared" }>>;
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
  if (!studio.build && run.integration === null && run.status !== "planning") return false;
  return (
    node.isolation === "worktree" ||
    studio.profiles[node.capability]?.workspace === "isolated" ||
    Boolean(node.allowedPathsOverride?.length)
  );
}

function nodeLink({ memory, ui }: Studio, id: string) {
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
