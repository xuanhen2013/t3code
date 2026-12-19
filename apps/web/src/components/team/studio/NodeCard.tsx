import { isTeamTerminal } from "./teamStudio";
import type { TeamDagNode } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { TerminalIcon } from "lucide-react";
import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { Elapsed, formatGateCommand, ModelChip, NodeStatus, WorkspaceBadge } from "./BuildStatus";
import { useTeamVisibility } from "./BuildStatus";
import { isNodeIsolated, linkRing, nodeInteraction, type Studio } from "./teamStudio";
import { DiffTotals, LiveActivity, LiveDiff, useWorkerCheckout } from "./TeamWorkerActivity";

export function NodeCard({
  node,
  studio,
  graph = false,
}: {
  node: TeamDagNode;
  studio: Studio;
  graph?: boolean;
}) {
  const { controls, ui, labels, providers, records } = studio;
  const { run, environmentId } = controls;
  const gt = useGT();
  const state = run.nodeStates[node.id];
  const { visible, observe } = useTeamVisibility();
  const running = state?.status === "running" && !isTeamTerminal(run.status);
  const worker = visible && running && node.kind === "agent" ? state.childThreadId : null;
  const status = state?.status ?? "pending";
  const checkout = useWorkerCheckout(
    controls,
    node.kind === "agent" ? (state?.childThreadId ?? null) : null,
  );
  const isolated = isNodeIsolated(studio, node, checkout?.cwd ?? null);
  const selected = ui.selectedNodeId === node.id;
  const stats = records?.attempts.findLast(
    (attempt) => attempt.nodeId === node.id && attempt.attempt === state?.attempt,
  )?.diffStats;
  const task =
    node.kind === "agent" ? node.task : node.command ? formatGateCommand(node.command) : null;
  return (
    <button
      ref={running && node.kind === "agent" && state.childThreadId ? observe : undefined}
      type="button"
      {...nodeInteraction(studio, node.id)}
      className={cn(
        "relative flex w-full min-w-0 cursor-pointer flex-col gap-2 overflow-hidden rounded-xl border bg-card p-3 text-start text-xs shadow-xs outline-none hover:border-foreground/30 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
        graph ? "h-full" : "min-h-32",
        selected && "border-info/70 bg-info/5",
        linkRing,
      )}
    >
      <span
        aria-hidden
        className={cn(
          "absolute inset-y-2 start-0 w-0.5 rounded-e-full",
          running
            ? "bg-info"
            : status === "failed"
              ? "bg-destructive"
              : status === "succeeded"
                ? "bg-success"
                : status === "blocked"
                  ? "bg-warning"
                  : "bg-muted-foreground/30",
        )}
      />
      <span className="flex w-full items-center gap-1.5">
        {node.kind === "gate" && <TerminalIcon className="size-3.5" />}
        <span className="me-auto truncate text-sm font-semibold">{node.title}</span>
        <NodeStatus status={status} />
      </span>
      {!studio.build && node.kind === "agent" && (
        <span className="truncate">{labels[node.capability]}</span>
      )}
      {(state?.resolvedModel || state?.startedAt) && (
        <span className="flex w-full items-center justify-between gap-1.5">
          {state?.resolvedModel ? (
            <ModelChip providers={providers} selection={state.resolvedModel} />
          ) : null}
          {state?.startedAt && (
            <span className="ms-auto shrink-0 text-muted-foreground">
              <Elapsed start={state.startedAt} end={state.completedAt ?? run.completedAt} />
            </span>
          )}
        </span>
      )}
      <span className="mt-auto flex w-full flex-wrap items-center gap-1">
        {!graph && node.kind === "agent" && <WorkspaceBadge isolated={isolated} />}
        {state?.stale && (
          <Badge size="sm" variant="warning">
            {gt`Stale`} V{state.basedOnReqVersion}
          </Badge>
        )}
        {state && state.attempt > 1 && (
          <Badge size="sm" variant="outline">
            {gt`Attempt`} {state.attempt}
          </Badge>
        )}
        {worker && isolated ? (
          <LiveDiff threadId={worker} controls={controls} />
        ) : stats ? (
          <DiffTotals {...stats} />
        ) : null}
      </span>
      {studio.build ? (
        <span className="flex w-full items-center gap-1 overflow-hidden border-t pt-1.5 text-2xs text-muted-foreground">
          <span className="min-w-0 truncate">{state?.resolvedModel?.model ?? node.title}</span> →
          <span
            className={cn(
              "shrink-0",
              studio.build.gate.status === "passed" && "text-success-foreground",
              studio.build.gate.status === "failed" && "text-destructive-foreground",
            )}
          >{gt`CLI gate`}</span>{" "}
          →
          <span
            className={cn(
              "truncate",
              studio.build.audit?.blocking === 0 && "text-success-foreground",
            )}
          >
            {studio.build.fixRound > 0 &&
            (!studio.build.audit || (!studio.build.audit.waived && studio.build.audit.blocking > 0))
              ? gt`Rework ${{ round: studio.build.fixRound }}/${{ max: studio.build.maxAutoFixRounds }}`
              : gt`Audit` + " · " + studio.build.challenge.model}
          </span>
        </span>
      ) : (
        <span className="grid w-full min-w-0 border-t pt-1.5 text-muted-foreground">
          {worker ? (
            <LiveActivity environmentId={environmentId} threadId={worker} />
          ) : (
            <span className="truncate">
              {(!selected && state?.output?.summary) || task || node.title}
            </span>
          )}
        </span>
      )}
    </button>
  );
}
