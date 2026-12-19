import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, TeamSnapshot } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ChevronRightIcon, UsersIcon } from "lucide-react";
import { useState } from "react";
import type { TeamTimelineSummary } from "../../session-logic";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PublishOutcome, TeamRunDetails } from "./TeamRunInspectorPanel";
import { useOpenTeamWorker } from "./useTeamLifecycle";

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
  const get = useAtomCommand(serverEnvironment.team.get);
  const onOpenWorker = useOpenTeamWorker(scopeThreadRef(environmentId, summary.parentThreadId));
  const [expanded, setExpanded] = useState(false);
  const [loading, setLoading] = useState(false);
  const [snapshot, setSnapshot] = useState<TeamSnapshot | null>(null);
  if (!enabled) return null;
  const version = summary.reqVersion ?? snapshot?.reqVersion;
  const outcome = summary.publishOutcome ?? snapshot?.publishOutcome;
  const toggle = async () => {
    setExpanded(!expanded);
    if (expanded || snapshot || loading) return;
    setLoading(true);
    const result = await get({
      environmentId,
      input: { threadId: summary.parentThreadId, teamId: summary.teamId },
    });
    if (result._tag === "Success") setSnapshot(result.value.activeRun ?? null);
    setLoading(false);
  };
  return (
    <section className="rounded-xl border text-sm">
      <button
        type="button"
        className="flex w-full cursor-pointer items-center gap-2 p-3 text-start"
        aria-expanded={expanded}
        onClick={() => void toggle()}
      >
        <UsersIcon className="size-4 shrink-0" />
        <span className="shrink-0 font-medium">
          {summary.status === "completed"
            ? gt`Team completed`
            : summary.status === "cancelled"
              ? gt`Team cancelled`
              : gt`Team failed`}
          {version !== undefined ? ` · V${version}` : null}
        </span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">
          {summary.goal ?? snapshot?.ledger.goal}
        </span>
        {outcome ? <PublishOutcome outcome={outcome} /> : null}
        <ChevronRightIcon className={expanded ? "size-4 rotate-90" : "size-4"} />
      </button>
      {expanded ? (
        <div className="border-t p-3">
          {snapshot ? (
            <TeamRunDetails
              run={snapshot}
              environmentId={environmentId}
              onOpenWorker={onOpenWorker}
            />
          ) : loading ? (
            gt`Loading…`
          ) : (
            gt`Team details unavailable`
          )}
        </div>
      ) : null}
    </section>
  );
}
