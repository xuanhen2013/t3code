import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isTeamTerminal, resolveEffectiveCapabilityProfiles } from "@t3tools/client-runtime/team";
import type { EnvironmentId, TeamRunHistory, TeamSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChartNoAxesGanttIcon,
  Clock3Icon,
  LayoutGridIcon,
  NetworkIcon,
  UsersIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";
import { useStableCallback } from "../../../hooks/useStableCallback";
import type { TeamStudioTarget } from "../../../rightPanelStore";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { RenderErrorBoundary } from "../../RenderErrorBoundary";
import { Badge } from "../../ui/badge";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { TeamRunMenu } from "../TeamRunMenu";
import { Elapsed, PublishOutcome, RunStatus, studioScrollId } from "../teamPresentation";
import { useTeamControls, useTeamThread } from "../useTeamLifecycle";
import { useTeamSnapshot } from "../useTeamSnapshot";
import { TeamLedgerBus } from "./TeamLedgerBus";
import { TeamNodeInspectorDrawer } from "./TeamNodeInspectorDrawer";
import { TeamStageView } from "./TeamStageView";
import { TeamTimelineView } from "./TeamTimelineView";
import TeamTriageBanner from "./TeamTriageBanner";
import { ledgerEntries, useStudioState, type Studio } from "./teamStudio";

const TeamGraphView = lazy(() => import("./TeamGraphView"));
type Target = TeamStudioTarget & { environmentId: EnvironmentId };

export default function TeamStudioPanel(props: Target) {
  return (
    <RunPanel
      key={JSON.stringify([props.environmentId, props.coordinatorThreadId, props.teamId])}
      {...props}
    />
  );
}

function RunPanel({ environmentId, coordinatorThreadId: threadId, teamId }: Target) {
  const gt = useGT();
  const ref = scopeThreadRef(environmentId, threadId);
  const { state } = useTeamThread(ref);
  const live = state?.activeRun?.teamId === teamId ? state.activeRun : null;
  const archived = state?.archivedRuns.find((item) => item.teamId === teamId);
  const revision = live?.revision ?? archived?.revision;
  const canRead = useAtomValue(serverEnvironment.team.history.permissionAtom(environmentId));
  const snapshot = useTeamSnapshot(environmentId, threadId, teamId, !live, archived?.revision);
  const [lastLive, remember] = useState(live);
  if (live && live !== lastLive) remember(live);
  const history = useStableCallback(
    useAtomCommand(serverEnvironment.team.history, { reportFailure: false }),
  );
  const [loaded, setLoaded] = useState<{
    revision: number | undefined;
    records: TeamRunHistory | null;
  }>();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh immutable history on revisions, never on streamed gate output
  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    const { signal } = controller;
    void history({ environmentId, input: { threadId, teamId } }, { signal }).then((result) => {
      if (signal.aborted) return;
      const records = result._tag === "Success" ? result.value : null;
      setLoaded({
        revision,
        records: records?.parentThreadId === threadId && records.teamId === teamId ? records : null,
      });
    });
    return () => controller.abort();
  }, [canRead, environmentId, threadId, teamId, history, revision]);
  const terminal =
    archived && lastLive
      ? { ...lastLive, ...archived, pendingActions: [], pendingWorkerRequests: [] }
      : null;
  const run =
    live ?? (snapshot && snapshot.revision >= (revision ?? 0) ? snapshot : (terminal ?? lastLive));
  if (!canRead || !run)
    return (
      <div className="p-4 text-xs text-muted-foreground">
        {canRead && snapshot === undefined ? gt`Loading…` : gt`Team details unavailable`}
      </div>
    );
  return (
    <StudioBody
      environmentId={environmentId}
      run={run}
      readOnly={isTeamTerminal(run.status) || (!live && !!lastLive)}
      records={loaded?.records}
      busy={!loaded || revision !== loaded.revision}
      snapshotFailed={!!lastLive && !live && snapshot === null}
    />
  );
}

function StudioBody({
  run,
  environmentId,
  records,
  readOnly,
  busy,
  snapshotFailed,
}: {
  run: TeamSnapshot;
  environmentId: EnvironmentId;
  records: TeamRunHistory | null | undefined;
  readOnly: boolean;
  busy: boolean;
  snapshotFailed: boolean;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const ui = useStudioState(environmentId, run);
  const clearHover = useStableCallback(ui.clearHover);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- leaving a tab can unmount hovered elements without firing pointerleave
  useEffect(() => () => clearHover(), [clearHover]);
  const controls = useTeamControls(scopeThreadRef(environmentId, run.parentThreadId), run);
  if (!controls) return null;
  const providers = config?.providers ?? [];
  const profiles = config
    ? resolveEffectiveCapabilityProfiles({
        providers,
        settings: config.settings,
        projectId: run.projectId,
        threadModelSelection: null,
      })
    : {};
  const labels = Object.fromEntries(
    Object.entries(profiles).map(([id, value]) => [id, value.profile.label]),
  );
  const nodes = run.dag.phases.flatMap((phase) => phase.nodes);
  const memory = ledgerEntries(run, nodes);
  const studio: Studio = {
    controls: readOnly ? { ...controls, canOperate: false } : controls,
    ui,
    nodes,
    memory,
    profiles,
    labels,
    providers,
    records,
  };
  const outcome = run.publishOutcome ?? run.integration?.publishOutcome;

  const lenses = [
    ["stage", LayoutGridIcon, gt`Stage`],
    ["graph", NetworkIcon, gt`Graph`],
    ["timeline", ChartNoAxesGanttIcon, gt`Timeline`],
  ] as const;
  return (
    <section
      aria-label={gt`Team Studio`}
      aria-busy={busy}
      className="@container flex h-full min-w-0 flex-col overflow-hidden bg-background text-xs"
    >
      <header className="shrink-0 space-y-2.5 border-b bg-card/50 px-3 py-3 @[720px]:px-5">
        <div className="flex flex-wrap items-center gap-1.5">
          <UsersIcon className="size-4 text-info-foreground" />
          <h3 className="me-auto font-semibold">{gt`Team Studio`}</h3>
          <RunStatus status={run.status} />
          <Badge variant="outline">V{run.reqVersion}</Badge>
          {outcome && (readOnly || outcome !== "none") ? (
            <PublishOutcome outcome={outcome} />
          ) : null}
          <span className="inline-flex items-center gap-1 text-muted-foreground">
            <Clock3Icon className="size-3" />
            {(!readOnly || run.completedAt) && (
              <Elapsed start={run.createdAt} end={run.completedAt} />
            )}
          </span>
          {!readOnly && <TeamRunMenu {...controls} />}
        </div>
        <SharedTooltipTrigger
          label={run.ledger.goal}
          render={<p className="line-clamp-2 text-sm leading-snug font-medium wrap-anywhere" />}
        >
          {run.ledger.goal}
        </SharedTooltipTrigger>
        <div className="grid grid-cols-3 gap-0.5 rounded-lg border bg-muted/50 p-0.5">
          {lenses.map(([key, Icon, label]) => (
            <button
              key={key}
              type="button"
              aria-pressed={ui.activeLens === key}
              className="flex min-h-7 cursor-pointer items-center justify-center gap-1.5 rounded-md px-1 text-muted-foreground hover:text-foreground aria-pressed:bg-background aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-xs"
              onClick={() => ui.switchLens(key)}
            >
              <Icon className="size-3.5" />
              {label}
            </button>
          ))}
        </div>
      </header>
      <div
        id={studioScrollId(environmentId, run)}
        className={
          ui.activeLens === "graph" && nodes.length > 0
            ? "flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto overscroll-contain px-3 py-3 @[720px]:px-5"
            : "min-h-0 flex-1 space-y-3 overflow-y-auto overscroll-contain px-3 py-3 @[720px]:px-5"
        }
      >
        {snapshotFailed && (
          <p className="text-warning-foreground">{gt`Team details unavailable`}</p>
        )}
        {!readOnly && <TeamTriageBanner {...controls} />}
        <TeamLedgerBus studio={studio} />
        {ui.activeLens === "timeline" ? (
          <TeamTimelineView studio={studio} />
        ) : !nodes.length ? (
          <p className="text-muted-foreground">{readOnly ? gt`No tasks` : gt`Planning`}</p>
        ) : ui.activeLens === "graph" ? (
          <RenderErrorBoundary
            fallback={<TeamStageView studio={studio} layered />}
            resetKeys={[run.teamId]}
          >
            <Suspense fallback={gt`Loading…`}>
              <TeamGraphView studio={studio} />
            </Suspense>
          </RenderErrorBoundary>
        ) : (
          <TeamStageView studio={studio} />
        )}
      </div>
      {ui.selectedNodeId && (
        <TeamNodeInspectorDrawer
          key={ui.selectedNodeId + ":" + ui.selectedAttempt}
          studio={studio}
          nodeId={ui.selectedNodeId}
        />
      )}
    </section>
  );
}
