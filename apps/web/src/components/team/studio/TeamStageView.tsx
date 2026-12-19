import { isTeamTerminal } from "@t3tools/client-runtime/team";
import type { TeamDagNode, TeamDagPhase } from "@t3tools/contracts";
import { useGT, useMessages } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleDotIcon,
  CircleIcon,
  FilesIcon,
  TerminalIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { currentPhase } from "../teamControls";
import {
  describeRole,
  Elapsed,
  formatGateCommand,
  ModelChip,
  NodeStatus,
  RoleIcon,
  WorkspaceBadge,
} from "../teamPresentation";
import { useTeamVisibility } from "../useTeamSnapshot";
import { TeamConvergenceSpine } from "./TeamConvergenceSpine";
import { isNodeIsolated, linkRing, nodeInteraction, nodeLink, type Studio } from "./teamStudio";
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
  const m = useMessages(),
    gt = useGT();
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
        {node.kind === "agent" ? (
          <RoleIcon id={node.capability} />
        ) : (
          <span className="grid size-6 shrink-0 place-items-center rounded-lg bg-muted">
            <TerminalIcon className="size-3.5" />
          </span>
        )}
        <span className="me-auto truncate font-medium">
          {node.kind === "agent"
            ? describeRole(node.capability, labels[node.capability], m).title
            : gt`Verification gate`}
        </span>
        <NodeStatus status={status} />
      </span>
      <span
        className={cn(
          "w-full font-semibold wrap-anywhere",
          graph ? "truncate" : "line-clamp-2 text-sm",
        )}
      >
        {node.title}
      </span>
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
      <span className="grid w-full min-w-0 border-t pt-1.5 text-muted-foreground">
        {worker ? (
          <LiveActivity environmentId={environmentId} threadId={worker} />
        ) : (
          <span className="truncate">
            {(!selected && state?.output?.summary) || task || node.title}
          </span>
        )}
      </span>
    </button>
  );
}

function phaseState(studio: Studio, phase: TeamDagPhase) {
  const states = phase.nodes.map((node) => studio.controls.run.nodeStates[node.id]);
  const done = states.every((s) => s?.status === "succeeded" || s?.status === "skipped");
  const running = states.some((s) => s?.status === "running");
  const starts = states.flatMap((s) => (s?.startedAt ? [s.startedAt] : [])).sort();
  const ends = states.flatMap((s) => (s?.completedAt ? [s.completedAt] : [])).sort();
  const outputs = studio.memory
    .filter((item) => phase.nodes.some((n) => item.producers.includes(n.id)))
    .reduce((total, item) => total + item.count, 0);
  const link = phase.nodes.map((n) => nodeLink(studio, n.id)).find(Boolean);
  return { done, running, start: starts[0] ?? null, end: ends.at(-1) ?? null, outputs, link };
}

export function TeamStageView({ studio, layered = false }: { studio: Studio; layered?: boolean }) {
  const { run } = studio.controls;
  const active = currentPhase(run);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const phases = run.dag.phases.map((phase, index) => {
    const state = phaseState(studio, phase);
    const current = !isTeamTerminal(run.status) && (state.running || active === index);
    // A phase rolls from upcoming to live to complete independently of earlier disclosure choices.
    const disclosure = (state.done ? "done:" : current ? "live:" : "upcoming:") + phase.id;
    return { phase, ...state, current, disclosure };
  });
  const toggle = (id: string, open: boolean) =>
    setExpanded((previous) => ({ ...previous, [id]: open }));
  return (
    <div className="space-y-3">
      <div className="flex gap-1 overflow-x-auto pb-1">
        {phases.map(({ phase, current, done, disclosure }, index) => {
          const Icon = done ? CheckCircle2Icon : current ? CircleDotIcon : CircleIcon;
          return (
            <button
              key={phase.id}
              type="button"
              onClick={(event) => {
                toggle(disclosure, true);
                event.currentTarget.ownerDocument
                  .getElementById(
                    !layered && phase.nodes[0] && phase.nodes.every((n) => n.kind === "gate")
                      ? "team-gate-" + run.teamId + "-" + phase.nodes[0].id
                      : "team-phase-" + run.teamId + "-" + phase.id,
                  )
                  ?.scrollIntoView({ block: "nearest" });
              }}
              aria-label={phase.title}
              className={cn(
                "flex min-w-16 flex-1 cursor-pointer items-center gap-1.5 rounded-md border-b-2 px-1.5 py-1.5 font-medium tabular-nums hover:bg-muted",
                done
                  ? "border-success/60 text-success-foreground"
                  : current
                    ? "border-info bg-info/5 text-info-foreground"
                    : "border-border text-muted-foreground",
              )}
            >
              <Icon className="size-3.5 shrink-0" />
              {index + 1}
              <span className="hidden truncate @[480px]:inline">{phase.title}</span>
            </button>
          );
        })}
      </div>
      {phases.map(({ phase, done, current, disclosure, start, end, outputs, link }, index) => {
        const open =
          layered ||
          !!link ||
          (expanded[disclosure] ??
            (current ||
              (!done && !!start) ||
              phase.nodes.some((n) => n.id === studio.ui.selectedNodeId)));
        const nodes = phase.nodes.filter((n) => layered || n.kind === "agent");
        if (!nodes.length) return null;
        return (
          <section
            className="space-y-2"
            id={"team-phase-" + run.teamId + "-" + phase.id}
            key={phase.id}
          >
            <h4>
              <button
                type="button"
                aria-expanded={open}
                disabled={layered}
                data-memory-link={link}
                onClick={() => toggle(disclosure, !open)}
                className={cn(
                  "flex w-full cursor-pointer items-center gap-2 rounded-lg px-2 py-1.5 text-start hover:bg-muted/70",
                  !open && "border bg-card",
                  linkRing,
                )}
              >
                {done ? (
                  <CheckCircle2Icon className="size-4 shrink-0 text-success-foreground" />
                ) : (
                  <span className="font-mono tabular-nums text-muted-foreground">
                    {String(index + 1).padStart(2, "0")}
                  </span>
                )}
                <span className="me-auto truncate font-medium">{phase.title}</span>
                {!open &&
                  phase.nodes
                    .slice(0, 3)
                    .map((n) =>
                      n.kind === "agent" ? (
                        <RoleIcon key={n.id} id={n.capability} />
                      ) : (
                        <TerminalIcon key={n.id} className="size-3.5" />
                      ),
                    )}
                {done && (
                  <span className="flex items-center gap-1.5 text-muted-foreground">
                    <FilesIcon className="size-3" />
                    {outputs}
                    {end && <Elapsed start={start} end={end} />}
                  </span>
                )}
                {!layered && (
                  <ChevronDownIcon
                    className={cn("size-3.5 shrink-0 text-muted-foreground", !open && "-rotate-90")}
                  />
                )}
              </button>
            </h4>
            {open && nodes.length > 0 && (
              <div className="grid gap-2 @[480px]:grid-cols-2 @[720px]:grid-cols-[repeat(auto-fit,minmax(218px,1fr))]">
                {nodes.map((node) => (
                  <NodeCard key={node.id} node={node} studio={studio} />
                ))}
              </div>
            )}
          </section>
        );
      })}
      {!layered && <TeamConvergenceSpine studio={studio} />}
    </div>
  );
}
