import { taskLoopStage } from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ExternalLinkIcon,
  LockKeyholeIcon,
  PauseIcon,
  PlayIcon,
  XIcon,
} from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { Button } from "../ui/button";
import { TaskCardSummary } from "./TaskLoopCard";
import { presetName, type Recipe } from "./TaskLoopRecipe";
import { modeLabel, taskLoopFailure, taskLoopReason } from "./taskLoopCopy";

export function TaskLoopRunwayBar({
  run,
  recipe,
  onOpen,
}: {
  run: TaskLoopRun;
  recipe: Recipe;
  onOpen: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mode = useAtomCommand(serverEnvironment.setTaskLoopReviewMode, { reportFailure: false });
  const pause = useAtomCommand(serverEnvironment.pauseTaskLoop, { reportFailure: false });
  const resume = useAtomCommand(serverEnvironment.resumeTaskLoop, { reportFailure: false });
  const cancel = useAtomCommand(serverEnvironment.cancelTaskLoop, { reportFailure: false });
  const { phase, executionThreadId, config, badge } = run;
  const final = phase === "completed" || phase === "failed";
  const locked = recipe.locked.has("reviewMode");
  const developer = presetName(
    { ...recipe, config },
    "developerPresetId",
    run.developerSelection?.model ?? "",
  );
  const labels = [
    gt`Task card`,
    gt`Development`,
    gt`Local checks`,
    gt`Independent review`,
    gt`Delivery`,
  ];
  const stage =
    !executionThreadId && (phase === "paused" || phase === "failed") ? 0 : taskLoopStage[phase];
  const mutate = async (action: "mode" | "pause" | "resume" | "cancel") => {
    setBusy(true);
    setError(null);
    const { environmentId } = recipe;
    const input = { runId: run.id, expectedRevision: run.revision };
    const result =
      action === "mode"
        ? await mode({
            environmentId,
            input: { ...input, reviewMode: config.reviewMode === "auto" ? "manual" : "auto" },
          })
        : await { pause, resume, cancel }[action]({ environmentId, input });
    if (result._tag === "Failure") setError(taskLoopFailure(result.cause, m));
    setBusy(false);
  };
  const reason = m(
    taskLoopReason[phase === "completed" ? "development_completed" : run.statusReason.code],
  );
  const waiting =
    run.statusReason.code === "pause_requested" || run.statusReason.code === "cancel_requested";
  return (
    <section
      data-testid="task-loop-runway"
      className="@container/runway pointer-events-auto min-w-0 overflow-hidden rounded-xl border border-border bg-background text-xs shadow-xs"
    >
      <ol className="flex items-center justify-between gap-1 px-2 py-2 sm:py-3 @[580px]/runway:px-3">
        {labels.map((label, index) => {
          const done =
            (index === 0 && !!run.card && stage > 0) || (phase === "completed" && index === 1);
          return (
            <li
              key={label}
              aria-current={stage === index && !done ? "step" : undefined}
              className={cn(
                "flex min-w-0 items-center gap-1 text-muted-foreground",
                index > 0 &&
                  "before:me-1 before:hidden before:h-px before:w-4 before:bg-border @[620px]/runway:before:block",
                stage === index && "font-semibold text-info-foreground",
                stage === index && badge.needsAttention && "text-warning-foreground",
                done && "text-success-foreground",
              )}
            >
              <span
                className={cn(
                  "flex size-4 shrink-0 items-center justify-center rounded-full bg-muted text-3xs",
                  index === stage && "bg-info/10",
                  done && "bg-success/10",
                )}
              >
                {done ? <CheckIcon className="size-3" /> : index + 1}
              </span>
              <span className="truncate">{label}</span>
              {index === 1 && developer && (
                <span className="hidden max-w-24 truncate font-normal @[460px]/runway:inline">
                  {developer}
                </span>
              )}
            </li>
          );
        })}
      </ol>
      {phase !== "awaiting_card" && phase !== "challenging" && (
        <div className="flex flex-wrap items-center gap-0.5 border-t border-border bg-muted/25 px-1 py-1.5 @[560px]/runway:gap-1 @[560px]/runway:px-2">
          {run.card && (
            <Button
              size="compact"
              variant="ghost"
              aria-expanded={expanded}
              onClick={() => setExpanded(!expanded)}
            >
              {labels[0]}
              <ChevronDownIcon className={cn("size-3", expanded && "rotate-180")} />
            </Button>
          )}
          <span className="me-1 border-e border-input ps-1 pe-2 text-2xs tabular-nums text-muted-foreground">{gt`Round ${{ round: badge.round }}/${{ limit: badge.maxRounds }}`}</span>
          <Button
            size="compact"
            data-testid="task-loop-mode"
            variant="secondary"
            disabled={busy || locked || final || waiting}
            title={locked ? gt`Locked by your organization` : gt`Review mode`}
            onClick={() => void mutate("mode")}
          >
            {m(modeLabel[config.reviewMode])}
            {locked ? (
              <LockKeyholeIcon className="size-3" />
            ) : (
              !final && <ArrowLeftRightIcon className="size-3" />
            )}
          </Button>
          <span
            className={cn(
              "min-w-0 flex-1 basis-12 px-1 font-semibold wrap-anywhere text-info-foreground",
              badge.needsAttention && "text-warning-foreground",
              phase === "completed" && "text-success-foreground",
            )}
          >
            {reason}
          </span>
          {executionThreadId && (
            <Button size="compact" variant="ghost" onClick={() => onOpen(executionThreadId)}>
              {gt`View execution`}
              <ExternalLinkIcon className="size-3" />
            </Button>
          )}
          {phase === "developing" && (
            <Button
              size="compact"
              variant="outline"
              disabled={busy || waiting}
              onClick={() => void mutate("pause")}
            >
              <PauseIcon />
              {gt`Pause and take over`}
            </Button>
          )}
          {phase === "paused" && (
            <Button size="compact" disabled={busy} onClick={() => void mutate("resume")}>
              <PlayIcon />
              {gt`Resume`}
            </Button>
          )}
          {(phase === "failed" || phase === "paused") && (
            <Button
              size="compact"
              variant="ghost"
              disabled={busy}
              onClick={() => void mutate("cancel")}
            >
              <XIcon />
              {phase === "failed" ? gt`Dismiss alert` : gt`Cancel`}
            </Button>
          )}
        </div>
      )}
      {error && (
        <div className="px-3 pb-2 text-destructive-foreground" role="alert">
          {error}
        </div>
      )}
      {expanded && run.card && <TaskCardSummary card={run.card} />}
    </section>
  );
}
