import {
  type taskLoopDevelopment,
  taskLoopReview,
  taskLoopReviewers,
  taskLoopReviewProgress,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import { useGT, useMessages } from "gt-react";
import { CheckIcon, CircleAlertIcon, CircleIcon } from "lucide-react";
import type { ReactNode } from "react";
import { cn } from "~/lib/utils";
import { DevelopmentRows, ReviewerRows } from "./TaskLoopDevelopment";
import type { TaskPlan } from "./TaskLoopPlanState";
import { taskLoopReason } from "./taskLoopCopy";

type StepState = "current" | "done" | "waiting" | "attention" | "skipped";
type Review = ReturnType<typeof taskLoopReview>;

function Step({
  label,
  state,
  detail,
  children,
}: {
  label: string;
  state: StepState;
  detail: ReactNode;
  children?: ReactNode;
}) {
  const current = state === "current";
  return (
    <li
      aria-current={current ? "step" : undefined}
      data-state={state}
      className="group/step flex min-w-0 gap-2"
    >
      <span aria-hidden="true" className="flex w-3.5 shrink-0 flex-col items-center">
        <span className="flex h-5 items-center">
          {state === "done" ? (
            <CheckIcon className="size-3.5 text-success-foreground" />
          ) : state === "attention" ? (
            <CircleAlertIcon className="size-3 text-warning-foreground" />
          ) : current ? (
            <span className="size-2 rounded-full bg-info" />
          ) : (
            <CircleIcon className="size-2.5 text-muted-foreground/65" />
          )}
        </span>
        <span className="w-px flex-1 bg-border group-last/step:invisible" />
      </span>
      <div className="min-w-0 flex-1 pb-2 group-last/step:pb-0">
        <div className="flex flex-wrap items-baseline gap-x-3 leading-5 wrap-anywhere">
          <span
            className={cn(
              "font-medium",
              state === "waiting" || state === "skipped"
                ? "text-muted-foreground"
                : "text-foreground",
            )}
          >
            {label}
          </span>
          <span
            className={cn(
              "flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1",
              (state === "waiting" || state === "skipped") && "text-muted-foreground/75",
            )}
          >
            {detail}
          </span>
        </div>
        {children}
      </div>
    </li>
  );
}

function PlanStep({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { run, recipe } = plan;
  const label = gt({ context: "task progress step" })`Plan`;
  if (run.reviewOrigin) return <Step label={label} state="skipped" detail={gt`Skipped`} />;
  const panel = taskLoopReviewers(run, recipe.presets, "challenge");
  const checking = run.phase === "challenging";
  const stopped = !run.card && (run.phase === "paused" || run.phase === "failed");
  const direct = !panel.entries.length && !run.throughMessageId && !run.questions.length;
  const result = checking
    ? gt`Reviewing`
    : stopped
      ? run.phase === "failed"
        ? gt`Failed`
        : gt`Paused`
      : direct
        ? gt`Started directly from your request`
        : gt`Confirmed`;
  const native = panel.entries.some((member) => member.threadId || member.status === "skipped");
  const reviewers = native ? [] : checking ? panel.selected : panel.entries;
  return (
    <Step
      label={label}
      state={checking ? "current" : stopped ? "attention" : "done"}
      detail={
        <>
          <span>{result}</span>
          {reviewers.map(({ selection, name, status }) => (
            <span
              key={JSON.stringify(selection)}
              className="inline-flex items-baseline rounded bg-accent px-1.5 text-2xs text-foreground/75"
            >
              <bdi>{status && status !== "succeeded" ? gt`${{ name }} (no response)` : name}</bdi>
            </span>
          ))}
        </>
      }
    >
      {native && <ReviewerRows plan={plan} members={panel.entries} />}
    </Step>
  );
}

function ChecksStep({ run, review }: { run: TaskLoopRun; review: Review }) {
  const gt = useGT();
  const m = useMessages();
  const code = run.statusReason.code;
  const { checks, snapshot } = review;
  const failed = checks.filter((check) => !check.passed);
  const scripts = (failed.length ? failed : checks).map((check) => check.name).join(", ");
  let state: StepState = "attention";
  let detail: string;
  if (run.phase === "challenging" || run.phase === "developing") {
    state = "waiting";
    detail = gt`Waiting`;
  } else if (run.phase === "checking" && (!snapshot || code !== "checks_failed")) {
    state = "current";
    detail = gt`Running local checks…`;
  } else if (code === "test_protected") detail = gt`Blocked changes to tests or checks`;
  else if (
    code === "snapshot_incomplete" ||
    code === "checks_unconfigured" ||
    code === "no_changes"
  )
    detail = m(taskLoopReason[code]);
  else if (failed.length) detail = gt`Local checks failed (${{ scripts }})`;
  else if (checks.length) {
    state = "done";
    detail = gt`Local checks passed (${{ passed: checks.length - failed.length }}/${{ total: checks.length }}: ${{ scripts }})`;
  } else {
    state = "waiting";
    detail = run.phase === "completed" ? gt`Skipped` : gt`Waiting`;
  }
  const fixes = run.autoFixCounts?.check;
  return (
    <Step
      label={gt`Test protection and local checks`}
      state={state}
      detail={
        <>
          <span>{detail}</span>
          {!!fixes && (
            <span className="tabular-nums">{gt`Automatic fixes: ${{ count: fixes }}`}</span>
          )}
        </>
      }
    />
  );
}

function ReviewStep({ plan, review }: { plan: TaskPlan; review: Review }) {
  const gt = useGT();
  const { run, recipe } = plan;
  const code =
    run.phase === "challenging" || run.phase === "developing" || run.phase === "checking"
      ? null
      : run.statusReason.code;
  const panel = taskLoopReviewProgress(run, recipe.presets);
  const native = panel.some((member) => member.threadId || member.status === "skipped");
  const reviewing = run.phase === "reviewing";
  const failed = code === "review_failed" || code === "review_timeout";
  const skipped = run.phase === "completed" && code === "development_completed";
  const hasResults = panel.some((member) => member.status === "succeeded" || member.count > 0);
  const released = run.phase === "delivering" || (run.phase === "completed" && !skipped);
  const attention =
    failed ||
    code === "manual_review" ||
    code === "review_decision" ||
    code === "circuit_breaker" ||
    (!released && review.blockers.length > 0);
  const reviewed =
    !!review.snapshot && !skipped && (hasResults || released || code === "ready_to_commit");
  const state = attention ? "attention" : reviewing ? "current" : reviewed ? "done" : "waiting";
  const fallback = skipped
    ? gt`Skipped`
    : failed
      ? gt`No response`
      : attention
        ? gt`Waiting for your decision`
        : reviewing
          ? gt`Reviewing`
          : reviewed
            ? gt`Passed`
            : gt`Waiting`;
  const fixes = run.autoFixCounts?.review;
  const showResults = panel.length > 0 && !skipped && (hasResults || failed);
  return (
    <Step
      label={gt`Independent cross-review`}
      state={state}
      detail={
        <>
          {!showResults && <span>{fallback}</span>}
          {!native &&
            panel.map(({ selection, name, status, count }) => {
              let result = fallback;
              if (status === "timed_out" || status === "failed")
                result = hasResults ? gt`No response (using other reviews)` : gt`No response`;
              else if (count) result = gt`Findings: ${{ count }}`;
              else if (status === "succeeded" && !attention) result = gt`Passed`;
              return (
                <span
                  key={JSON.stringify(selection)}
                  className="inline-flex flex-wrap items-baseline gap-x-1.5 rounded bg-accent px-1.5 text-2xs text-foreground/75"
                >
                  <bdi className="font-medium">{name}</bdi>
                  {showResults && <span className="text-muted-foreground">{result}</span>}
                </span>
              );
            })}
          {!!fixes && (
            <span className="tabular-nums">{gt`Automatic fixes: ${{ count: fixes }}`}</span>
          )}
        </>
      }
    >
      {native && <ReviewerRows plan={plan} members={panel} />}
    </Step>
  );
}

function DeliveryStep({ run }: { run: TaskLoopRun }) {
  const gt = useGT();
  const m = useMessages();
  const {
    phase,
    statusReason: { code },
    deliveryReceipt,
  } = run;
  const sha = deliveryReceipt?.commitSha?.slice(0, 8);
  const existing = run.latestSnapshot?.matchesHead;
  const active = phase === "delivering";
  const done = phase === "completed" && code !== "development_completed";
  const blocked =
    code === "ready_to_commit" ||
    code === "push_failed" ||
    code === "commit_failed" ||
    code === "gitee_remote_unavailable";
  const summary = active
    ? sha
      ? gt`Pushing to Gitee…`
      : existing
        ? m(taskLoopReason.delivering)
        : gt`Committing…`
    : code === "ready_to_commit"
      ? existing
        ? gt`Confirm pushing this branch to Gitee`
        : gt`Waiting for you to confirm the commit`
      : done || blocked
        ? m(taskLoopReason[code])
        : phase === "completed"
          ? gt`Skipped`
          : gt`Waiting`;
  return (
    <Step
      label={gt({ context: "task progress step" })`Delivery`}
      state={active ? "current" : done ? "done" : blocked ? "attention" : "waiting"}
      detail={
        <>
          <span>{summary}</span>
          {sha && <code className="rounded bg-accent px-1.5">{sha}</code>}
        </>
      }
    />
  );
}

export function TaskLoopTimeline({
  plan,
  development,
}: {
  plan: TaskPlan;
  development: ReturnType<typeof taskLoopDevelopment>;
}) {
  const gt = useGT();
  const { run } = plan;
  const { phase } = run;
  const review = taskLoopReview(run);
  const waiting =
    phase === "challenging" ||
    (!run.executionThreadId &&
      !development.snapshot &&
      !development.parallel &&
      (phase === "paused" || phase === "failed"));
  return (
    <ol className="mt-1.5 ms-4 min-w-0 pb-1">
      <PlanStep plan={plan} />
      <Step
        label={gt({ context: "task progress step" })`Development`}
        state={
          development.skipped
            ? "skipped"
            : waiting
              ? "waiting"
              : development.attention
                ? "attention"
                : phase === "developing"
                  ? "current"
                  : "done"
        }
        detail={
          development.skipped ? (
            <>
              <span>{gt`Skipped`}</span>
              <span className="rounded bg-accent/75 px-1.5 text-2xs">
                {run.reviewOrigin === "branch"
                  ? gt`Reviewing branch changes directly`
                  : gt`Reviewing uncommitted changes directly`}
              </span>
            </>
          ) : waiting ? (
            gt`Waiting`
          ) : run.reviewOrigin ? (
            gt`Fixes`
          ) : run.config.useWorktree ? (
            gt`Separate branch`
          ) : null
        }
      >
        {!waiting && !development.skipped && (
          <DevelopmentRows plan={plan} development={development} />
        )}
      </Step>
      <ChecksStep run={run} review={review} />
      <ReviewStep plan={plan} review={review} />
      <DeliveryStep run={run} />
    </ol>
  );
}
