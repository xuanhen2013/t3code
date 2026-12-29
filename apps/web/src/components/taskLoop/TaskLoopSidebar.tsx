import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { taskLoopIsRunning } from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import * as Atom from "effect/reactivity/Atom";
import { useMessages } from "gt-react";
import { cn } from "~/lib/utils";
import { environmentAtomList, environmentIdsKey } from "~/state/environmentAtomList";
import { serverEnvironment } from "~/state/server";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { taskLoopReason } from "./taskLoopCopy";

const executionThreads = environmentAtomList(
  "sidebar-task-executions",
  Atom.family((id: EnvironmentId) =>
    Atom.make((get) => [id, get(serverEnvironment.taskLoopExecutionThreadIdsAtom(id))] as const),
  ),
);

export function useTaskLoopSidebar(
  environments: ReadonlySet<EnvironmentId>,
  threads: readonly EnvironmentThreadShell[],
) {
  const entries = useAtomValue(executionThreads(environmentIdsKey([...environments])));
  if (!entries.some(([, ids]) => ids.size)) return threads;
  const hidden = new Map(entries);
  return threads.filter((thread) => !hidden.get(thread.environmentId)?.has(thread.id));
}

export function TaskLoopMarker({ run }: { run: TaskLoopRun }) {
  const m = useMessages();
  const { needsAttention } = run.badge;
  if (
    ["completed", "failed", "cancelled"].includes(run.phase) ||
    (!needsAttention && !taskLoopIsRunning(run))
  )
    return null;
  const reason = m(taskLoopReason[run.statusReason.code]);
  return (
    <SharedTooltipTrigger
      label={reason}
      side="right"
      render={
        <span
          role="img"
          aria-label={reason}
          data-task-loop-color={needsAttention ? "amber" : "blue"}
          className={cn("size-2 shrink-0 rounded-full", needsAttention ? "bg-warning" : "bg-info")}
        />
      }
    />
  );
}
