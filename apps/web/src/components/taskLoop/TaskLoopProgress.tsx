import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  taskLoopIsRunning,
  taskLoopDevelopment,
  taskLoopReviewers,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import { useGT, useMessages } from "gt-react";
import { use } from "react";
import { cn } from "~/lib/utils";
import { useThreadWorkspace } from "~/state/entities";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "~/state/vcs";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import { TaskLoopPlanContext, type TaskPlan } from "./TaskLoopPlanState";
import { ManagePresets, RecipePopover } from "./TaskLoopRecipe";
import { ReviewPanel } from "./ReviewPanel";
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

export function TaskLoopProgress() {
  const plan = use(TaskLoopPlanContext);
  const gt = useGT();
  const m = useMessages();
  if (!plan) return null;
  const { run, recipe, busy, act } = plan;
  const {
    phase,
    statusReason: { code },
  } = run;
  const stopped = phase === "paused" || phase === "failed";
  const multiple = (run.reviewerSelections?.length ?? 0) > 1;
  const challenging = phase === "challenging" && multiple;
  if (!stopped && !challenging && !taskLoopIsRunning(run)) return null;
  const stopping = code === "pause_requested" || code === "cancel_requested";
  const adjust = [
    "preset_missing",
    "provider_unavailable",
    "model_unavailable",
    "isolation_unavailable",
  ].includes(code);
  const developer =
    recipe.presets.find((p) => p.id === run.config.developerPresetId)?.alias ??
    run.developerSelection?.model;
  const reviewer = run.reviewerSelection?.model;
  const parallel = taskLoopDevelopment(run, recipe.presets);
  const status =
    stopped || stopping
      ? m(taskLoopReason[code])
      : parallel
        ? gt`Developing in parallel (${{ done: parallel.done }}/${{ count: parallel.count }} done · ${{ developers: parallel.names }})`
        : phase === "developing"
          ? [
              developer ? gt`Developing (${{ developer }})` : m(taskLoopReason.running),
              run.config.useWorktree ? gt`Separate branch` : null,
            ]
              .filter(Boolean)
              .join(" · ")
          : challenging
            ? [
                gt`Cross-checking the plan`,
                taskLoopReviewers(run, recipe.presets, "challenge").names,
              ].join(" · ")
            : phase === "reviewing" && multiple
              ? gt`Cross-checking changes (${{ reviewers: taskLoopReviewers(run, recipe.presets, "review").names }})`
              : phase === "reviewing" && reviewer && reviewer !== run.developerSelection?.model
                ? gt`Reviewing changes with ${{ reviewer }}`
                : m(
                    taskLoopReason[
                      phase === "checking" || phase === "reviewing" ? phase : "delivering"
                    ],
                  );
  const resume = () =>
    void act(phase === "failed" ? "retry" : plan.editable && run.card ? "save" : "resume");
  return (
    <div className="chat-content-lane min-w-0 py-1">
      <div
        data-testid="task-loop-progress"
        className="flex min-w-0 items-center gap-1 text-xs text-muted-foreground"
      >
        <span
          className={cn("me-1 size-1.5 shrink-0 rounded-full", stopped ? "bg-warning" : "bg-info")}
        />
        <SharedTooltipTrigger
          label={status}
          render={<span role="status" className="min-w-0 flex-1 truncate" />}
        >
          {status}
        </SharedTooltipTrigger>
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
            {!parallel && plan.onDiff && run.executionThreadId && <ViewChanges plan={plan} />}
            {phase !== "delivering" && !stopping && (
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
      {stopped && !run.card && <ReviewPanel plan={plan} stage="challenge" />}
    </div>
  );
}
