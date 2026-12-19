import { ArenaPanel } from "./ArenaPanel";
import { useAtomValue } from "@effect/atom-react";
import type {
  AttemptSummary,
  BuildRun,
  ScopedThreadRef,
  TeamNodeState,
  TeamAttemptRecord,
  WaveSummary,
  WorkbenchGetResult,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { lazy, Suspense, type ReactNode } from "react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useDiffPanelStore } from "../../diffPanelStore";
import { useRightPanelStore, selectThreadRightPanelState } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { NodeCard } from "../team/studio/NodeCard";
import { BuildConvergence } from "../team/studio/TeamConvergenceSpine";
import { SliceInspectorDrawer } from "../team/studio/TeamNodeInspectorDrawer";
import { TeamTimelineView } from "../team/studio/TeamTimelineView";
import { useStudioState, type Studio } from "../team/studio/teamStudio";
import { Button } from "../ui/button";
import type { useWorkbench } from "./useWorkbench";

const Graph = lazy(() => import("../team/studio/TeamGraphView"));
type Editor = ReturnType<typeof useWorkbench>;
function status(a?: AttemptSummary): TeamNodeState["status"] {
  if (!a || a.status === "queued") return "pending";
  if (a.status === "stale" || a.status === "waiting") return "blocked";
  return a.status;
}
function projection(wave: WaveSummary, snapshot: WorkbenchGetResult) {
  const build = wave.build!;
  const attempts = snapshot.attempts.filter((a) => a.waveId === wave.id);
  const records: TeamAttemptRecord[] = [];
  const states: Record<string, TeamNodeState> = {};
  for (const [index, a] of attempts.entries()) {
    const state: TeamNodeState = {
      status: status(a),
      childThreadId: a.childThreadId ?? null,
      resolvedModel: a.model ?? null,
      basedOnReqVersion: wave.revision,
      stale: a.status === "stale",
      attempt: a.generation,
      reworkCount: a.round - 1,
      startedAt: a.startedAt ?? null,
      completedAt: a.completedAt ?? null,
    };
    if ((states[a.slotId]?.attempt ?? 0) < a.generation) states[a.slotId] = state;
    const stats = build.candidates.find((c) => c.id === a.candidateId)?.diffStats;
    if (state.status !== "pending" && state.status !== "running")
      records.push({
        attemptSeq: index + 1,
        nodeId: a.slotId,
        attempt: a.generation,
        status: state.status,
        reqVersion: wave.revision,
        childThreadId: state.childThreadId,
        resolvedModel: state.resolvedModel,
        startedAt: state.startedAt,
        completedAt: a.completedAt ?? wave.updatedAt,
        reason: a.error ?? null,
        reworkCount: state.reworkCount,
        ...(stats ? { diffStats: stats } : {}),
      });
  }
  const run: BuildRun = {
    teamId: wave.id,
    parentThreadId: wave.parentThreadId,
    projectId: snapshot.spec!.projectId,
    status:
      wave.status === "succeeded"
        ? "completed"
        : wave.status === "waiting"
          ? "paused"
          : wave.status === "queued"
            ? "planning"
            : wave.status,
    reqVersion: wave.revision,
    createdAt: wave.createdAt,
    completedAt: wave.completedAt ?? null,
    pendingActions: [],
    nodeStates: states,
    integration: null,
    publishOutcome: wave.publishOutcome,
  };
  return { run, attempts, records };
}
function Session({
  thread,
  editor,
  wave,
  children,
}: {
  thread: ScopedThreadRef;
  editor: Editor;
  wave: WaveSummary;
  children: ReactNode;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const snapshot = editor.snapshot!;
  const build = wave.build!;
  const { run, attempts, records } = projection(wave, snapshot);
  const session = useStudioState(thread.environmentId, run);
  const ui = {
    ...session,
    select: (id: string | null, generation?: number) => {
      const attempt = attempts.findLast(
        (a) => a.slotId === id && (generation === undefined || a.generation === generation),
      );
      if (
        attempt?.childThreadId &&
        attempt.worktreePath &&
        attempt.status === "running" &&
        attempt.stage === "slice"
      ) {
        const worker = scopeThreadRef(thread.environmentId, attempt.childThreadId);
        const store = useDiffPanelStore.getState();
        store.selectGitRepository(worker, null);
        store.selectGitScope(worker, "unstaged");
      }
      session.select(id, generation);
    },
  };
  const controls: Studio["controls"] = {
    environmentId: thread.environmentId,
    run,
    canOperate: editor.canControl,
    onOpenWorker: (id) => useRightPanelStore.getState().openThread(thread, id),
    onRetry: (slotId) =>
      void editor.change({
        control: { waveId: wave.id, expectedRevision: wave.revision, command: "retry", slotId },
      }),
  };
  const nodes = build.slices.map((s) => ({
    id: s.id,
    kind: "agent" as const,
    capability: "slice",
    title: s.title,
    dependsOn: s.dependsOn,
    task: s.model.model,
    isolation: "worktree" as const,
  }));
  const studio: Studio = {
    controls,
    ui,
    nodes,
    memory: [],
    providers: config?.providers ?? [],
    profiles: {},
    labels: {},
    build,
    records: { teamId: wave.id, parentThreadId: thread.threadId, attempts: records, events: [] },
  };
  const current = attempts.findLast(
    (a) =>
      a.slotId === ui.selectedNodeId &&
      (ui.selectedAttempt === null || a.generation === ui.selectedAttempt),
  );
  const lens = ui.activeLens;
  const stages: Record<NonNullable<AttemptSummary["stage"]>, string> = {
    freeze: gt`Pending`,
    slice: gt`Build`,
    gate: gt`CLI gate`,
    audit: gt`Audit`,
    fix: gt`Rework`,
    resolve: gt`Resolve conflicts`,
    compose: gt`Combine changes`,
    publish: gt`Publish`,
    dispose: gt`Cleanup`,
  };
  const timeline: Studio = {
    ...studio,
    nodes: [
      ...nodes,
      ...Array.from(
        new Map(
          attempts
            .filter((a) => a.stage && a.stage !== "slice")
            .map((a) => [
              a.slotId,
              { kind: "gate" as const, id: a.slotId, title: stages[a.stage!], dependsOn: [] },
            ]),
        ).values(),
      ),
    ],
  };
  return (
    <>
      <div
        role="tablist"
        className="flex shrink-0 items-center gap-1 overflow-x-auto border-b px-2 py-1.5"
      >
        {(["stage", "graph", "timeline"] as const).map((value) => (
          <Button
            key={value}
            role="tab"
            size="xs"
            aria-selected={lens === value}
            variant={lens === value ? "outline" : "ghost-muted"}
            onClick={() => ui.switchLens(value)}
          >
            {value === "stage"
              ? gt`Document`
              : value === "graph"
                ? gt`Dependency graph`
                : gt`Timeline`}
          </Button>
        ))}
      </div>
      {lens === "stage" ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <div className="space-y-2 px-3 pt-3">
            {nodes.map((node) => (
              <NodeCard key={node.id} node={node} studio={studio} />
            ))}
            <BuildConvergence
              editor={editor}
              thread={thread}
              wave={wave}
              onInspect={(tab) => ui.select(tab === "diff" ? "@final" : "@" + tab)}
            />
          </div>
          {children}
        </div>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto p-2 text-xs">
          {lens === "graph" ? (
            <Suspense fallback={gt`Loading…`}>
              <Graph studio={studio} />
            </Suspense>
          ) : (
            <TeamTimelineView studio={timeline} />
          )}
        </div>
      )}
      {ui.selectedNodeId && (
        <SliceInspectorDrawer
          key={current?.id ?? ui.selectedNodeId}
          thread={thread}
          attempt={current}
          wave={wave}
          title={
            timeline.nodes.find((n) => n.id === ui.selectedNodeId)?.title ?? gt`Combined changes`
          }
          onClose={() => ui.select(null)}
          onOpen={controls.onOpenWorker}
        />
      )}
    </>
  );
}
export function BuildStudio({
  thread,
  editor,
  waves,
  children,
}: {
  thread: ScopedThreadRef;
  editor: Editor;
  waves: readonly WaveSummary[];
  children: ReactNode;
}) {
  const selected = useRightPanelStore(
    (s) => selectThreadRightPanelState(s.byThreadKey, thread).selectedSpecSession,
  );
  const wave =
    waves.find((w) => w.id === selected) ??
    waves.findLast((w) => w.status === "running" || w.status === "waiting") ??
    waves.at(-1);
  if (!wave || (!wave.build && !wave.arena) || !editor.snapshot?.spec)
    return <div className="min-h-0 flex-1 overflow-y-auto">{children}</div>;
  return (
    <>
      {waves.length > 1 && (
        <div className="flex gap-1 overflow-x-auto border-b px-2 py-1">
          {waves.map((w) => (
            <Button
              key={w.id}
              size="xs"
              variant={wave === w ? "outline" : "ghost-muted"}
              aria-pressed={w === wave}
              onClick={() => useRightPanelStore.getState().openSpecSession(thread, w.id)}
            >
              <span className="max-w-36 truncate">{w.intent}</span>
            </Button>
          ))}
        </div>
      )}
      {wave.arena ? (
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
          <ArenaPanel key={wave.id} thread={thread} editor={editor} wave={wave} />
          {children}
        </div>
      ) : (
        <Session key={wave.id} thread={thread} editor={editor} wave={wave}>
          {children}
        </Session>
      )}
    </>
  );
}
