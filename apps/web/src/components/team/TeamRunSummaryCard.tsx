import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { Clock3Icon, WorkflowIcon } from "lucide-react";
import type { TeamTimelineSummary } from "../../session-logic";
import { serverEnvironment } from "../../state/server";
import { Elapsed, OpenStudio, PublishOutcome, RunStatus } from "./teamPresentation";
import { useTeamSnapshot, useTeamVisibility } from "./useTeamSnapshot";

export function TeamRunSummaryCard({
  environmentId,
  summary,
}: {
  environmentId: EnvironmentId;
  summary: TeamTimelineSummary;
}) {
  const gt = useGT();
  const enabled = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.teamProtocolVersion !== undefined,
  );
  const { visible, observe } = useTeamVisibility();
  const snapshot = useTeamSnapshot(
    environmentId,
    summary.parentThreadId,
    summary.teamId,
    enabled && visible,
  );
  if (!enabled) return null;
  const version = summary.reqVersion ?? snapshot?.reqVersion;
  const outcome =
    summary.publishOutcome ?? snapshot?.publishOutcome ?? snapshot?.integration?.publishOutcome;
  const completed = summary.completedAt ?? snapshot?.completedAt;
  const nodes = snapshot?.dag.phases.flatMap((phase) => phase.nodes);
  return (
    <section
      ref={observe}
      className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card px-3.5 py-3 text-xs shadow-xs"
    >
      <div className="min-w-0 flex-1 basis-52 space-y-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <RunStatus status={summary.status} />
          {outcome && <PublishOutcome outcome={outcome} />}
          {version !== undefined && <span className="text-muted-foreground">V{version}</span>}
        </div>
        <p className="line-clamp-2 text-sm font-medium wrap-anywhere">
          {summary.goal ?? snapshot?.ledger.goal}
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-2 tabular-nums text-muted-foreground">
        {completed && (
          <>
            <Clock3Icon className="size-3.5" />
            <Elapsed start={summary.createdAt} end={completed} />
          </>
        )}
        {nodes && (
          <>
            <WorkflowIcon className="size-3.5" />
            {gt`Nodes`} {nodes.length}
          </>
        )}
      </div>
      <OpenStudio environmentId={environmentId} run={summary} replay />
    </section>
  );
}
