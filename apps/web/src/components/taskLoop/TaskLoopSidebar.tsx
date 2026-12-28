import { useAtomValue } from "@effect/atom-react";
import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  taskLoopColor,
  taskLoopPriority,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { serverEnvironment } from "~/state/server";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { taskLoopReason } from "./taskLoopCopy";

const environmentLoops = environmentAtomList(
  "sidebar-task-loops",
  Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(serverEnvironment.taskLoopAvailableAtom(environmentId))) return null;
      const runs = get(serverEnvironment.taskLoopRunsAtom(environmentId));
      const sources = new Map<string, TaskLoopRun>();
      for (const run of runs) {
        const key = scopedThreadKey(scopeThreadRef(environmentId, run.sourceThreadId));
        if (!sources.has(key)) sources.set(key, run);
      }
      return {
        environmentId,
        sources,
        attention: get(serverEnvironment.taskLoopAttentionCountAtom(environmentId)),
        executions: get(serverEnvironment.taskLoopExecutionThreadIdsAtom(environmentId)),
      };
    }),
  ),
);

type Filter = "all" | "loops" | "attention";
export function useTaskLoopSidebar(
  environments: ReadonlySet<EnvironmentId>,
  threads: readonly EnvironmentThreadShell[],
  projects: ReadonlySet<string> | null,
) {
  const snapshots = useAtomValue(environmentLoops(environmentIdsKey([...environments])));
  const [selection, select] = useState<Filter>("all");
  const priorities = new Map<string, number>();
  const attentionKeys = new Set<string>();
  const hidden = new Set<string>();
  let attention = 0;
  for (const snapshot of snapshots) {
    if (!snapshot) continue;
    const { environmentId, sources, executions } = snapshot;
    if (!projects) attention += snapshot.attention;
    for (const threadId of executions)
      hidden.add(scopedThreadKey(scopeThreadRef(environmentId, threadId)));
    for (const [key, run] of sources) {
      if (
        run.phase === "cancelled" ||
        (projects && !projects.has(`${environmentId}:${run.projectId}`))
      )
        continue;
      priorities.set(key, taskLoopPriority(run));
      if (run.badge.needsAttention) {
        attentionKeys.add(key);
        if (projects) attention++;
      }
    }
  }
  const filter = priorities.size ? selection : "all";
  const visible =
    filter === "all" && hidden.size === 0
      ? threads
      : threads.filter((thread) => {
          const key = scopedThreadKey(scopeThreadRef(thread.environmentId, thread.id));
          if (hidden.has(key)) return false;
          return (
            filter === "all" ||
            (filter === "attention" ? attentionKeys.has(key) : priorities.has(key))
          );
        });
  return {
    visible,
    filter,
    select,
    count: priorities.size,
    attention,
    priorities: filter === "all" ? null : priorities,
  };
}

export function TaskLoopFilters({
  state,
  reset,
}: {
  state: ReturnType<typeof useTaskLoopSidebar>;
  reset: () => void;
}) {
  const gt = useGT();
  const { filter, select, attention, count } = state;
  if (!count) return null;
  return (
    <div
      data-testid="task-loop-filters"
      className="mx-2 mt-1 flex min-w-0 gap-0.5 rounded-lg bg-sidebar-foreground/5 p-0.5"
    >
      {(
        [
          ["all", gt`All`, null],
          ["loops", gt`Task loops`, count],
          ["attention", gt`Needs a decision`, attention],
        ] as const
      ).map(([value, label, total]) => (
        <button
          type="button"
          key={value}
          aria-pressed={value === filter}
          className={cn(
            "flex min-w-0 grow items-center justify-center gap-1 rounded-md px-1 py-1 text-2xs font-medium text-muted-foreground hover:text-foreground",
            value === filter && "bg-background text-foreground shadow-xs",
            value === "attention" && attention > 0 && "text-warning-foreground",
          )}
          onClick={() => {
            reset();
            select(value);
          }}
        >
          <span className="truncate">{label}</span>
          {total !== null && <span className="tabular-nums">{total}</span>}
        </button>
      ))}
    </div>
  );
}

const badgeClasses = {
  amber: "bg-warning/15 text-warning-foreground",
  blue: "bg-info/10 text-info-foreground",
  violet: "bg-task-loop/10 text-task-loop-foreground",
  green: "bg-success/10 text-success-foreground",
  none: "hidden",
};

export function TaskLoopMarker({ run }: { run: TaskLoopRun }) {
  const gt = useGT();
  const m = useMessages();
  const color = taskLoopColor(run);
  const reason = m(
    taskLoopReason[run.phase === "completed" ? "development_completed" : run.statusReason.code],
  );
  const label =
    color === "amber"
      ? gt`Needs a decision`
      : color === "green"
        ? gt`Completed`
        : color === "violet"
          ? gt`Checking`
          : run.phase === "developing"
            ? m(taskLoopReason.running)
            : reason;
  return (
    <SharedTooltipTrigger
      label={reason}
      side="right"
      render={
        <span
          data-task-loop-color={color}
          aria-label={`${label} · ${reason}`}
          className={cn(
            "inline-flex max-w-[42%] shrink-0 items-center gap-1 rounded-full px-1.5 py-0.5 text-3xs leading-tight font-medium",
            badgeClasses[color],
          )}
        />
      }
    >
      <span className="size-1.5 shrink-0 rounded-full bg-current" />
      <span className="truncate">{label}</span>
    </SharedTooltipTrigger>
  );
}
