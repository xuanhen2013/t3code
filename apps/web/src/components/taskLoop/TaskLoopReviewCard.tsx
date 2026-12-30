import {
  taskLoopAcceptsGuidance,
  taskLoopReview,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type {
  TaskLoopLocalCheckResult,
  TaskLoopTestProtectionViolation,
} from "@t3tools/contracts/taskLoop";
import { msg, useGT, useMessages } from "gt-react";
import { CheckCircle2Icon, CircleAlertIcon, ScaleIcon, ShieldAlertIcon } from "lucide-react";
import { use, useState } from "react";
import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { DeliveryActions, DeliveryDetails } from "./TaskLoopDelivery";
import { Finding, ReviewPath, TaskLoopFindings } from "./TaskLoopFindings";
import { TaskLoopPlanContext, type TaskPlan } from "./TaskLoopPlanState";
import { ReviewDetailsSummary, ReviewPanel } from "./ReviewPanel";
import { ManagePresets } from "./TaskLoopRecipe";
import { taskLoopReason } from "./taskLoopCopy";

const violationLabels = {
  deleted_test: msg("Test deleted"),
  renamed_test: msg("Test renamed"),
  skipped_test: msg("Test skipped"),
  weakened_assertion: msg("Weakened assertion"),
  modified_existing_test: msg("Existing test changed"),
  modified_gate_config: msg("Check configuration changed"),
  modified_check_script: msg("Check script changed"),
} satisfies Record<TaskLoopTestProtectionViolation["kind"], string>;

function PauseAction({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  return (
    <Button
      variant="ghost-muted"
      size="compact"
      disabled={plan.busy}
      onClick={() => void plan.act("pause")}
    >
      {gt`Pause for now`}
    </Button>
  );
}

function SubtaskIssue({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { run, busy, act } = plan;
  const paths =
    run.statusReason.code === "subtask_scope_violation"
      ? run.subtaskRuns?.flatMap((item) => item.scopeViolationPaths ?? [])
      : run.subtaskConflictPaths;
  return (
    <>
      <ul className="max-h-36 space-y-0.5 overflow-auto text-muted-foreground">
        {[...new Set(paths)].map((path) => (
          <li key={path}>
            <code>{path}</code>
          </li>
        ))}
      </ul>
      <footer className="flex flex-wrap items-center gap-1.5">
        <Button
          size="xs-multiline"
          disabled={busy}
          onClick={() => void act({ kind: "resolve_subtask_issue", action: "resolve_with_lead" })}
        >
          {gt`Let the lead developer resolve and continue`}
        </Button>
        <Button
          variant="secondary"
          size="xs-multiline"
          disabled={busy}
          onClick={() => void act({ kind: "resolve_subtask_issue", action: "retry_single" })}
        >
          {gt`Restart with one developer`}
        </Button>
        <PauseAction plan={plan} />
      </footer>
    </>
  );
}

function TestProtection({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const m = useMessages();
  const { run, busy, act } = plan;
  const violations = run.protectionViolations ?? [];
  const forceVisiblePaths = violations.map((item) => item.path);
  const paths = [...new Set(violations.filter((item) => item.revertible).map((item) => item.path))];
  const partial = violations.some((item) => !item.revertible);
  return (
    <>
      <ul className="space-y-2">
        {violations.map((item) => (
          <li key={item.id}>
            <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span className="font-medium">{m(violationLabels[item.kind])}</span>
              <ReviewPath
                plan={plan}
                target={{
                  path: item.path,
                  side: [
                    "deleted_test",
                    "renamed_test",
                    "weakened_assertion",
                    "modified_existing_test",
                  ].includes(item.kind)
                    ? "old"
                    : "new",
                  ...(item.line ? { line: item.line } : {}),
                  forceVisiblePaths,
                }}
              />
            </div>
            <p className="text-muted-foreground">
              {item.summary} {!item.revertible && gt`Restore this file manually.`}
            </p>
          </li>
        ))}
      </ul>
      <footer className="flex flex-wrap items-center gap-1.5">
        <Button
          size="xs-multiline"
          className="max-w-full"
          disabled={busy || !paths.length}
          onClick={() => void act({ kind: "revert_tests_and_fix", ...(partial ? { paths } : {}) })}
        >
          {gt`Restore existing tests and continue`}
        </Button>
        <Button
          variant="secondary"
          size="xs-multiline"
          className="max-w-full"
          disabled={busy || !violations.length}
          onClick={() => void act({ kind: "allow_test_changes" })}
        >
          {gt`Allow these changes`}
        </Button>
        <PauseAction plan={plan} />
      </footer>
    </>
  );
}

function CheckLog({ check }: { check: TaskLoopLocalCheckResult }) {
  const gt = useGT();
  return (
    <div>
      <div className="flex flex-wrap items-baseline gap-x-2 text-muted-foreground">
        <span>{gt`Round ${{ round: check.round }}`}</span>
        <code>{check.name}</code>
        <span className={check.passed ? "text-success-foreground" : "text-destructive-foreground"}>
          {check.timedOut ? gt`Timed out` : check.passed ? gt`Passed` : gt`Failed`}
        </span>
        <span className="tabular-nums">{gt`${{ duration: check.durationMs }} ms`}</span>
        <span>{gt`Exit ${{ code: check.exitCode ?? "–" }}`}</span>
      </div>
      <pre
        dir="ltr"
        className="mt-1 max-h-40 overflow-auto rounded-md bg-muted/50 px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap wrap-anywhere"
      >
        {check.outputTail || gt`No output`}
      </pre>
    </div>
  );
}

type Review = ReturnType<typeof taskLoopReview>;

function ReviewDetails({ plan, review }: { plan: TaskPlan; review: Review }) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const { run } = plan;
  const { checks, history, historyChecks } = review;
  const low = taskLoopAcceptsGuidance(run) && !review.blockers.length ? [] : review.low;
  const historyCount = history.length + historyChecks.length;
  return (
    <details className="group/details" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <ReviewDetailsSummary />
      {open && (
        <div className="mt-2 space-y-2">
          <ReviewPanel plan={plan} stage="review" details />
          {run.latestSnapshot && run.phase !== "completed" && (
            <div className="flex flex-wrap gap-x-2 text-muted-foreground">
              <code>{run.branch}</code>
              <span>{gt`Files changed: ${{ count: run.latestSnapshot.changedPaths.length }}`}</span>
            </div>
          )}
          {checks.map((check) => (
            <CheckLog key={check.id} check={check} />
          ))}
          {!!low.length && <p className="font-medium">{gt`Low-priority suggestions`}</p>}
          {low.map((item) => (
            <Finding key={item.id} plan={plan} finding={item} />
          ))}
          {historyCount > 0 && (
            <p className="font-medium">{gt`Previous rounds (${{ count: historyCount }})`}</p>
          )}
          {historyChecks.map((check) => (
            <CheckLog key={check.id} check={check} />
          ))}
          {history.map((item) => (
            <Finding key={item.id} plan={plan} finding={item} history />
          ))}
        </div>
      )}
    </details>
  );
}

function DecisionTitle({ plan, review }: { plan: TaskPlan; review: Review }) {
  const gt = useGT();
  const count = review.blockers.length;
  const decisions = review.blockers.filter((item) => item.kind === "decision").length;
  if (plan.run.statusReason.code === "circuit_breaker") {
    if (review.checks.some((item) => !item.passed))
      return gt`Local checks still fail after automatic fixes.`;
    const rounds = plan.run.badge.round;
    return gt`After ${{ rounds }} rounds of fixes, issues still open: ${{ count }}`;
  }
  return decisions
    ? gt`Design choices that need your decision: ${{ decisions }}`
    : gt`Review suggestions to confirm: ${{ count: count || review.low.length }}`;
}

export function TaskLoopReviewCard() {
  const plan = use(TaskLoopPlanContext);
  const gt = useGT();
  const m = useMessages();
  if (!plan) return null;
  const { run } = plan;
  const done = run.phase === "completed";
  if (!done && run.phase !== "awaiting_decision") return null;
  const code = run.statusReason.code;
  const review = taskLoopReview(run);
  const protection = code === "test_protected";
  const interactive = taskLoopAcceptsGuidance(run);
  const delivery = ["ready_to_commit", "push_failed", "gitee_remote_unavailable"].includes(code);
  const Icon = done
    ? CheckCircle2Icon
    : protection
      ? ShieldAlertIcon
      : interactive
        ? ScaleIcon
        : CircleAlertIcon;
  const reason =
    code === "ready_to_commit" && run.latestSnapshot?.matchesHead
      ? gt`Confirm pushing this branch to Gitee`
      : code === "snapshot_incomplete" && run.latestSnapshot?.incompleteReason
        ? run.latestSnapshot.incompleteReason
        : code === "checks_unconfigured"
          ? gt`Add a trusted test, typecheck, lint or check script in project settings.`
          : m(taskLoopReason[code]);
  return (
    <div className="chat-content-lane min-w-0 py-2">
      <section
        data-testid="task-loop-review"
        className={cn(
          "min-w-0 space-y-2.5 rounded-xl px-3 py-3 text-xs leading-relaxed wrap-anywhere sm:px-4",
          done ? "bg-success/5" : "bg-muted/40",
        )}
      >
        <h3
          className={cn(
            "flex items-start gap-2 text-sm font-medium",
            done && "text-success-foreground",
          )}
        >
          <Icon className={cn("mt-0.5 size-4 shrink-0", protection && "text-warning-foreground")} />
          <span>{interactive ? <DecisionTitle plan={plan} review={review} /> : reason}</span>
        </h3>
        <ReviewPanel plan={plan} stage="review" />
        {done ? (
          <DeliveryDetails run={run} review={review} />
        ) : code === "subtask_merge_conflict" || code === "subtask_scope_violation" ? (
          <SubtaskIssue plan={plan} />
        ) : protection ? (
          <TestProtection plan={plan} />
        ) : interactive ? (
          <TaskLoopFindings plan={plan} review={review} />
        ) : delivery ? (
          <DeliveryActions plan={plan} />
        ) : (
          <footer className="flex flex-wrap items-center gap-1.5">
            <Button
              size="compact"
              disabled={plan.busy}
              onClick={() => void plan.act("resume")}
            >{gt`Check again`}</Button>
            {code === "review_failed" && (
              <ManagePresets environmentId={plan.threadRef.environmentId} />
            )}
            <PauseAction plan={plan} />
          </footer>
        )}
        {(!done && run.latestSnapshot) || run.localChecks?.length || run.findings?.length ? (
          <ReviewDetails key={run.latestSnapshot?.id ?? run.id} plan={plan} review={review} />
        ) : null}
      </section>
    </div>
  );
}
