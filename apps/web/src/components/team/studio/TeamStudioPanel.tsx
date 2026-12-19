import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { isTeamTerminal } from "@t3tools/client-runtime/team";
import type { EnvironmentId, TeamRunHistory, TeamSnapshot } from "@t3tools/contracts";
import { msg, useGT, useMessages } from "gt-react";
import { UsersIcon } from "lucide-react";
import { lazy, Suspense, useEffect, useState } from "react";

import { useClientSettings } from "../../../hooks/useSettings";
import { useStableCallback } from "../../../hooks/useStableCallback";
import type { TeamStudioTarget } from "../../../rightPanelStore";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { formatShortTimestamp } from "../../../timestampFormat";
import { RenderErrorBoundary } from "../../RenderErrorBoundary";
import { Badge } from "../../ui/badge";
import { InlineButton } from "../../ui/button";
import { PublishOutcome, statusLabels, TeamRunDetails } from "../TeamRunInspectorPanel";
import { useOpenTeamWorker, useTeamThread } from "../useTeamLifecycle";

const TeamDagPreview = lazy(() => import("./TeamDagPreview"));

const runStatus = {
  planning: msg("Planning"),
  running: msg("Running"),
  merging: msg("Merging"),
  verifying: msg("Verifying"),
  paused: msg("Paused"),
  paused_conflict: msg("Merge conflict"),
  paused_dirty_parent: msg("Parent checkout has changes"),
  paused_approval: msg("Waiting for approval"),
  completed: msg("Team completed"),
  cancelled: msg("Team cancelled"),
  failed: msg("Team failed"),
};

export default function TeamStudioPanel({
  environmentId,
  coordinatorThreadId: threadId,
  teamId,
}: TeamStudioTarget & { environmentId: EnvironmentId }) {
  const ref = scopeThreadRef(environmentId, threadId);
  const { state } = useTeamThread(ref);
  const live = state?.activeRun?.teamId === teamId ? state.activeRun : null;
  const archived = state?.archivedRuns.find((item) => item.teamId === teamId);
  const archivedRevision = archived?.revision;
  const revision = live?.revision ?? archivedRevision;
  const canRead = useAtomValue(serverEnvironment.team.history.permissionAtom(environmentId));
  const get = useStableCallback(
    useAtomCommand(serverEnvironment.team.get, { reportFailure: false }),
  );
  const history = useStableCallback(
    useAtomCommand(serverEnvironment.team.history, { reportFailure: false }),
  );
  const [snapshot, setSnapshot] = useState<TeamSnapshot | null>();
  const [loaded, setLoaded] = useState<{
    revision: number | undefined;
    records: TeamRunHistory | null;
  }>();
  const [showGraph, setShowGraph] = useState(false);
  const records = loaded?.records;
  const onOpenWorker = useOpenTeamWorker(ref);
  const needsSnapshot = !live;
  const gt = useGT();
  const m = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- a terminal run leaves the live projection, so reload that exact run on handoff
  useEffect(() => {
    if (!canRead || !needsSnapshot) return;
    const controller = new AbortController();
    const { signal } = controller;
    void get({ environmentId, input: { threadId, teamId } }, { signal }).then((result) => {
      if (signal.aborted) return;
      const run = result._tag === "Success" ? result.value.activeRun : null;
      setSnapshot(
        run?.teamId === teamId &&
          run.parentThreadId === threadId &&
          (archivedRevision === undefined || run.revision >= archivedRevision)
          ? run
          : null,
      );
    });
    return () => controller.abort();
  }, [canRead, needsSnapshot, environmentId, threadId, teamId, get, archivedRevision]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refresh immutable history on revisions, never on streamed gate output
  useEffect(() => {
    if (!canRead) return;
    const controller = new AbortController();
    const { signal } = controller;
    void history({ environmentId, input: { threadId, teamId } }, { signal }).then((result) => {
      if (!signal.aborted)
        setLoaded({ revision, records: result._tag === "Success" ? result.value : null });
    });
    return () => controller.abort();
  }, [canRead, environmentId, threadId, teamId, history, revision]);

  const run = live ?? snapshot;
  if (!canRead || !run)
    return (
      <div className="p-4 text-xs text-muted-foreground">
        {canRead && run === undefined ? gt`Loading…` : gt`Team details unavailable`}
      </div>
    );
  const nodes = run.dag.phases.flatMap((phase) => phase.nodes);
  // Node ids are restricted to letters, numbers, underscores and dashes by the dispatcher.
  const topology = nodes
    .map((node) =>
      [
        node.id,
        ...node.dependsOn,
        ...(node.kind === "agent" ? (node.sourceDependsOn ?? []) : []),
      ].join(","),
    )
    .join("|");
  return (
    <section
      aria-label={gt`Team Studio`}
      aria-busy={!loaded || revision !== loaded.revision}
      className="h-full min-w-0 space-y-4 overflow-y-auto p-4 text-xs"
    >
      <header className="flex flex-wrap items-center gap-2">
        <UsersIcon className="size-4" />
        <h3 className="me-auto text-sm font-semibold">{gt`Team Studio`}</h3>
        <Badge variant="secondary">{m(runStatus[run.status])}</Badge>
        {run.publishOutcome && (isTeamTerminal(run.status) || run.publishOutcome !== "none") ? (
          <PublishOutcome outcome={run.publishOutcome} />
        ) : null}
      </header>
      {nodes.length > 0 ? (
        <div className="space-y-2">
          <InlineButton aria-expanded={showGraph} onClick={() => setShowGraph(!showGraph)}>
            {gt`Dependency graph`}
          </InlineButton>
          {showGraph ? (
            <RenderErrorBoundary fallback={gt`Team details unavailable`} resetKeys={[topology]}>
              <Suspense fallback={gt`Loading…`}>
                <TeamDagPreview key={topology} nodes={nodes} />
              </Suspense>
            </RenderErrorBoundary>
          ) : null}
        </div>
      ) : null}
      <TeamRunDetails
        inStudio
        run={run}
        environmentId={environmentId}
        onOpenWorker={onOpenWorker}
      />
      {records ? (
        <>
          <div className="space-y-2 border-t pt-3">
            <h4 className="font-medium">
              {gt`Attempts`} · {records.attempts.length}
            </h4>
            {records.attempts.map((attempt) => {
              const child = attempt.childThreadId;
              return (
                <div
                  key={attempt.attemptSeq}
                  className="flex flex-wrap items-center gap-2 tabular-nums"
                >
                  {child ? (
                    <InlineButton onClick={() => onOpenWorker(child)}>
                      {attempt.nodeId}
                    </InlineButton>
                  ) : (
                    <span>{attempt.nodeId}</span>
                  )}
                  <span className="text-muted-foreground">
                    #{attempt.attempt} · V{attempt.reqVersion}
                  </span>
                  <span>{m(statusLabels[attempt.status])}</span>
                  {attempt.diffStats ? (
                    <span className="ms-auto font-mono">
                      +{attempt.diffStats.additions} −{attempt.diffStats.deletions}
                    </span>
                  ) : null}
                </div>
              );
            })}
          </div>
          <div className="space-y-2 border-t pt-3">
            <h4 className="font-medium">
              {gt`Timeline`} · {records.events.length}
            </h4>
            <ol className="space-y-2">
              {records.events.map((event) => (
                <li key={event.seq} className="flex gap-2">
                  <time dateTime={event.at} className="shrink-0 tabular-nums text-muted-foreground">
                    {formatShortTimestamp(event.at, timestampFormat)}
                  </time>
                  <span className="min-w-0 wrap-anywhere">
                    V{event.reqVersion} · {event.nodeId ? event.nodeId + " · " : ""}
                    {event.summary}
                  </span>
                </li>
              ))}
            </ol>
          </div>
        </>
      ) : records === null ? (
        gt`Team history unavailable`
      ) : (
        gt`Loading…`
      )}
    </section>
  );
}
