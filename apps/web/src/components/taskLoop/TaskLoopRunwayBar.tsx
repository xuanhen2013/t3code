import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowLeftRightIcon,
  ArrowUpRightIcon,
  FileDiffIcon,
  FileTextIcon,
  LockKeyholeIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { use } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { TaskLoopPlanContext } from "./TaskLoopPlanState";
import { ManagePresets, RecipePopover, presetName } from "./TaskLoopRecipe";
import { modeLabel, taskLoopReason } from "./taskLoopCopy";

const statusDot = {
  amber: "bg-warning",
  blue: "bg-info",
  violet: "bg-task-loop",
  green: "bg-success",
  none: "hidden",
};

const decisionLabels: Partial<Record<TaskLoopRun["statusReason"]["code"], string>> = {
  test_protected: msg("Test protection"),
  checks_unconfigured: msg("No local checks"),
  review_decision: msg("Design choice · Your decision"),
  manual_review: msg("Review findings"),
  circuit_breaker: msg("Automatic fixes paused"),
  review_timeout: msg("Review timed out"),
  review_failed: msg("Review failed"),
  workspace_changed: msg("Workspace changed"),
  snapshot_incomplete: msg("Incomplete snapshot"),
  ready_to_commit: msg("Confirm local commit"),
  commit_failed: msg("Commit failed"),
  gitee_remote_unavailable: msg("Gitee remote unavailable"),
  push_failed: msg("Gitee push failed"),
};

export function TaskLoopRunwayBar({
  onOpen,
  onDiff,
  onDismiss,
}: {
  onOpen: (id: ThreadId) => void;
  onDiff: (() => void) | undefined;
  onDismiss: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const plan = use(TaskLoopPlanContext);
  if (!plan) return null;
  const { run, recipe, busy, act } = plan;
  const { phase, executionThreadId, badge } = run;
  const final = phase === "completed" || phase === "failed";
  const waiting =
    phase === "delivering" ||
    run.statusReason.code === "pause_requested" ||
    run.statusReason.code === "cancel_requested";
  const locked = recipe.locked.has("reviewMode");
  const showReason =
    phase === "failed" || (phase === "paused" && run.statusReason.code !== "user_paused");
  const canAdjust =
    showReason &&
    [
      "preset_missing",
      "provider_unavailable",
      "model_unavailable",
      "isolation_unavailable",
    ].includes(run.statusReason.code);
  const resume = () => void act(plan.editable && run.card ? "save" : "resume");
  const developer =
    phase === "developing"
      ? presetName(recipe, "developerPresetId", run.developerSelection?.model ?? "")
      : "";
  const status = m(taskLoopReason[run.statusReason.code]);
  const decision = phase === "awaiting_decision" && decisionLabels[run.statusReason.code];
  const branch = phase === "developing" && run.config.useWorktree ? gt`Separate branch` : "";
  const mode = m(modeLabel[recipe.config.reviewMode]);
  const planLabel = gt`Task plan`;
  const changes = gt({ context: "task plan, opens execution diff" })`Changes`;
  const open = gt`View execution`;
  const close = phase === "paused" ? gt`Cancel` : gt`Close`;
  return (
    <section
      data-testid="task-loop-runway"
      className="@container/runway pointer-events-auto flex min-w-0 items-center gap-0.5 rounded-full border border-border/75 bg-muted/30 px-1 py-0.5 text-xs"
    >
      <span className={cn("mx-1.5 size-1.5 shrink-0 rounded-full", statusDot[badge.color])} />
      <SharedTooltipTrigger
        label={[developer, status, branch].filter(Boolean).join(" · ")}
        render={
          phase === "awaiting_decision" ? (
            <button
              type="button"
              className="min-w-0 flex-1 cursor-pointer truncate text-start text-warning-foreground hover:underline"
              onClick={plan.openReview}
            />
          ) : (
            <div
              role="status"
              className={cn("min-w-0 flex-1", showReason ? "leading-4 wrap-anywhere" : "truncate")}
            />
          )
        }
      >
        {developer && (
          <bdi className="me-1 hidden max-w-1/2 truncate align-bottom font-medium @[320px]/runway:inline-block">
            {developer}
          </bdi>
        )}
        {decision ? m(decision) : status}
        {branch && (
          <span className="hidden text-muted-foreground @[470px]/runway:inline"> · {branch}</span>
        )}
      </SharedTooltipTrigger>
      <span className="mx-1 shrink-0 tabular-nums text-muted-foreground">
        {badge.round}/{badge.maxRounds}
      </span>
      {run.card && (
        <Button
          size="compact"
          variant="ghost"
          aria-label={planLabel}
          title={planLabel}
          onClick={plan.openPlan}
        >
          <FileTextIcon className="@[450px]/runway:hidden" />
          <span className="hidden max-w-24 truncate @[450px]/runway:inline">{planLabel}</span>
        </Button>
      )}
      {executionThreadId && (
        <Button
          size="compact"
          variant="ghost"
          aria-label={changes}
          title={changes}
          disabled={!onDiff}
          onClick={onDiff}
        >
          <FileDiffIcon className="@[450px]/runway:hidden" />
          <span className="hidden max-w-24 truncate @[450px]/runway:inline">{changes}</span>
        </Button>
      )}
      {canAdjust ? (
        plan.editable ? (
          <RecipePopover recipe={recipe} disabled={busy} onResume={resume} />
        ) : (
          <ManagePresets environmentId={recipe.environmentId} compact />
        )
      ) : (
        <Button
          size="compact"
          data-testid="task-loop-mode"
          variant="secondary"
          aria-label={mode}
          title={locked ? gt`Locked by your organization` : mode}
          disabled={busy || locked || final || waiting}
          onClick={() => {
            if (plan.editable && run.card)
              recipe.change({
                reviewMode: recipe.config.reviewMode === "auto" ? "manual" : "auto",
              });
            else void act("mode");
          }}
        >
          <span className="hidden max-w-28 truncate @[470px]/runway:inline">{mode}</span>
          {locked ? <LockKeyholeIcon /> : <ArrowLeftRightIcon />}
        </Button>
      )}
      {executionThreadId && (
        <Button
          size="compact"
          variant="ghost"
          aria-label={open}
          title={open}
          onClick={() => onOpen(executionThreadId)}
        >
          <span className="hidden @[620px]/runway:inline">{open}</span>
          <ArrowUpRightIcon />
        </Button>
      )}
      {!final &&
        (phase === "paused" ? (
          <Button
            size="compact"
            variant="ghost"
            aria-label={gt`Resume`}
            title={gt`Resume`}
            disabled={busy}
            onClick={resume}
          >
            <PlayIcon />
            <span className="hidden @[720px]/runway:inline">{gt`Resume`}</span>
          </Button>
        ) : (
          <Button
            size="compact"
            variant="ghost"
            aria-label={gt`Pause`}
            title={gt`Pause`}
            disabled={busy || waiting}
            onClick={() => void act("pause")}
          >
            <PauseIcon />
            <span className="hidden @[720px]/runway:inline">{gt`Pause`}</span>
          </Button>
        ))}
      {(final || phase === "paused") && (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={close}
          title={close}
          disabled={busy}
          onClick={phase === "completed" ? onDismiss : () => void act("cancel")}
        >
          <XIcon />
        </Button>
      )}
    </section>
  );
}
