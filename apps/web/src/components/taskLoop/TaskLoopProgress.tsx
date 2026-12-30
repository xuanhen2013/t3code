import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  taskLoopIsRunning,
  taskLoopHasPlanProgress,
  taskLoopDevelopment,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ChevronRightIcon } from "lucide-react";
import { use, useState } from "react";
import { cn } from "~/lib/utils";
import { useThreadWorkspace } from "~/state/entities";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "~/state/vcs";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import { TaskLoopPlanContext, type TaskPlan } from "./TaskLoopPlanState";
import { ManagePresets, RecipePopover } from "./TaskLoopRecipe";
import { TaskLoopTimeline } from "./TaskLoopTimeline";
import { taskLoopReason } from "./taskLoopCopy";

function ViewChanges({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { run, threadRef, cwd } = plan;
  const { environmentId } = threadRef;
  const workspace = useThreadWorkspace(
    run.executionThreadId ? scopeThreadRef(environmentId, run.executionThreadId) : null,
  );
  const checkout = workspace?.worktreePath ?? run.worktreePath ?? cwd;
  const captured = !!run.latestSnapshot?.changedPaths.length;
  const changes = useAtomValue(
    !captured && checkout
      ? chatGitStatusAtom(vcsEnvironment.status({ environmentId, input: { cwd: checkout } }))
      : NO_CHAT_GIT_STATUS_ATOM,
    (status) => status?.hasWorkingTreeChanges,
  );
  return captured || changes ? (
    <Button size="compact" variant="ghost-muted" onClick={plan.onDiff}>{gt`View diff`}</Button>
  ) : null;
}

function Progress({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const m = useMessages();
  const { run, recipe, busy, act } = plan;
  const {
    phase,
    statusReason: { code },
    badge,
  } = run;
  const parked = phase === "awaiting_decision" || phase === "completed";
  const [expanded, setExpanded] = useState(
    !parked ||
      (code === "review_failed" &&
        !!run.reviewPanel?.some((member) => member.status === "skipped")),
  );
  const stopped = phase === "paused" || phase === "failed";
  const challenging = phase === "challenging";
  const stopping = code === "pause_requested" || code === "cancel_requested";
  const adjust = [
    "preset_missing",
    "provider_unavailable",
    "model_unavailable",
    "isolation_unavailable",
  ].includes(code);
  const development = taskLoopDevelopment(run, recipe.presets);
  let status: string;
  if (parked && !expanded) status = gt`View execution history`;
  else if (phase === "completed") status = gt`Execution complete`;
  else if (phase === "awaiting_decision") status = gt`Waiting for your decision`;
  else if (stopped || stopping) status = m(taskLoopReason[code]);
  else if (challenging) status = gt`Cross-checking the plan`;
  else if (phase === "developing" && development.parallel) status = gt`Developing in parallel`;
  else if (phase === "developing" && run.reviewOrigin) status = gt`Applying fixes`;
  else if (phase === "reviewing" && (run.reviewerSelections?.length ?? 0) > 1)
    status = gt`Cross-checking changes`;
  else status = m(taskLoopReason[phase === "developing" ? "running" : code]);
  const resume = () =>
    void act(phase === "failed" ? "retry" : plan.editable && run.card ? "save" : "resume");
  const Chevron = expanded ? ChevronDownIcon : ChevronRightIcon;
  return (
    <div className="chat-content-lane min-w-0 py-1">
      <div data-testid="task-loop-progress" className="min-w-0 text-xs text-muted-foreground">
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            className="flex min-h-7 min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-sm text-start hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <Chevron className="size-3.5 shrink-0" aria-hidden="true" />
            <span
              aria-hidden="true"
              className={cn(
                "size-1.5 shrink-0 rounded-full",
                stopped || phase === "awaiting_decision"
                  ? "bg-warning"
                  : phase === "completed"
                    ? "bg-success"
                    : "bg-info",
              )}
            />
            <SharedTooltipTrigger
              label={status}
              render={
                <span
                  role="status"
                  className={cn("min-w-0 truncate", expanded && "font-medium text-foreground")}
                />
              }
            >
              {status}
            </SharedTooltipTrigger>
            {phase === "developing" && development.parallel && (
              <span className="shrink-0 tabular-nums">{gt`${{ done: development.done }}/${{ count: development.children.length }} done`}</span>
            )}
            {(taskLoopIsRunning(run) || badge.round > 1) && (
              <span className="shrink-0 text-2xs tabular-nums">{gt`Round ${{ round: badge.round }}/${{ max: badge.maxRounds }}`}</span>
            )}
          </button>
          {challenging ? (
            <Button
              size="compact"
              variant="ghost-muted"
              disabled={busy}
              onClick={() => void act("cancel")}
            >{gt`Cancel`}</Button>
          ) : stopped ? (
            <>
              {adjust && plan.editable ? (
                <RecipePopover recipe={recipe} disabled={busy} onResume={resume} />
              ) : (
                <>
                  {adjust && <ManagePresets environmentId={recipe.environmentId} compact />}
                  <Button
                    size="compact"
                    variant="ghost"
                    disabled={busy}
                    onClick={resume}
                  >{gt`Continue`}</Button>
                </>
              )}
              <Button
                size="compact"
                variant="ghost-muted"
                disabled={busy}
                onClick={() => void act("cancel")}
              >{gt`Cancel`}</Button>
            </>
          ) : (
            <>
              {(!development.parallel || run.latestSnapshot) &&
                (!parked || expanded) &&
                plan.onDiff &&
                (run.executionThreadId || run.reviewOrigin) && <ViewChanges plan={plan} />}
              {!parked && phase !== "delivering" && !stopping && (
                <Button
                  size="compact"
                  variant="ghost-muted"
                  disabled={busy}
                  onClick={() => void act("pause")}
                >{gt`Stop`}</Button>
              )}
            </>
          )}
        </div>
        {expanded && <TaskLoopTimeline plan={plan} development={development} />}
      </div>
    </div>
  );
}

export function TaskLoopProgress() {
  const plan = use(TaskLoopPlanContext);
  if (!plan) return null;
  const { run } = plan;
  if (
    run.phase === "awaiting_card" ||
    run.phase === "cancelled" ||
    (run.phase === "challenging" && !taskLoopHasPlanProgress(run))
  )
    return null;
  // Preserve a manual collapse across running phases. A stop, decision or receipt resets it.
  const mode = taskLoopIsRunning(run) ? "running" : run.phase;
  return <Progress key={`${run.id}:${mode}`} plan={plan} />;
}
