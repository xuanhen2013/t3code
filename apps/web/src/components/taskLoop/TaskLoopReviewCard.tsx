import { taskLoopReview } from "@t3tools/client-runtime/state/taskLoopPresentation";
import type {
  TaskLoopLocalCheckResult,
  TaskLoopTestProtectionViolation,
} from "@t3tools/contracts/taskLoop";
import { msg, useGT, useMessages } from "gt-react";
import {
  CheckCircle2Icon,
  ChevronDownIcon,
  CircleXIcon,
  ClipboardCheckIcon,
  ListChecksIcon,
  PauseCircleIcon,
  RefreshCwIcon,
  ShieldAlertIcon,
  Undo2Icon,
} from "lucide-react";
import { use, useState } from "react";
import { cn } from "~/lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { DeliveryActions, DeliveryDetails } from "./TaskLoopDelivery";
import { FindingHistory, ReviewPath, TaskLoopFindings } from "./TaskLoopFindings";
import { TaskLoopPlanContext, type TaskPlan } from "./TaskLoopPlanState";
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

function TestProtection({ plan, active }: { plan: TaskPlan; active: boolean }) {
  const gt = useGT();
  const m = useMessages();
  const { run, busy, act } = plan;
  const violations = run.protectionViolations ?? [];
  const forceVisiblePaths = violations.map((item) => item.path);
  const paths = [...new Set(violations.filter((item) => item.revertible).map((item) => item.path))];
  const partial = violations.some((item) => !item.revertible);
  return (
    <>
      <ul className="divide-y divide-destructive/10">
        {violations.map((item) => (
          <li className="min-w-0 space-y-1 py-1.5" key={item.id}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
              <Badge variant="error">{m(violationLabels[item.kind])}</Badge>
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
            <p className="text-muted-foreground">{item.summary}</p>
            {!item.revertible && (
              <p className="text-warning-foreground">{gt`Restore this file manually.`}</p>
            )}
          </li>
        ))}
      </ul>
      {active && (
        <footer className="flex flex-wrap items-center gap-1.5">
          <Button
            size="xs-multiline"
            className="max-w-full"
            disabled={busy || !paths.length}
            onClick={() =>
              void act({ kind: "revert_tests_and_fix", ...(partial ? { paths } : {}) })
            }
          >
            <Undo2Icon />
            {gt`Restore existing tests and fix only the implementation`}
          </Button>
          <Button
            variant="outline"
            size="xs-multiline"
            className="max-w-full"
            disabled={busy || !violations.length}
            onClick={() => void act({ kind: "allow_test_changes" })}
          >
            {gt`Allow these changes and continue checks`}
          </Button>
          <PauseAction plan={plan} />
        </footer>
      )}
    </>
  );
}

function LocalChecks({
  checks,
  history = false,
}: {
  checks: readonly TaskLoopLocalCheckResult[];
  history?: boolean;
}) {
  const gt = useGT();
  const failed = history ? undefined : checks.find((check) => !check.passed);
  if (!checks.length) return null;
  return (
    <div className="min-w-0 divide-y divide-border/50 rounded-lg bg-muted/40 px-2">
      {checks.map((check) => (
        <details key={check.id} className="group/check" open={failed === check}>
          <summary className="flex cursor-pointer list-none flex-wrap items-center gap-x-2 gap-y-0.5 py-1.5">
            <span
              className={cn(
                "flex items-center gap-1",
                check.passed ? "text-success-foreground" : "text-destructive-foreground",
              )}
            >
              {check.passed ? (
                <CheckCircle2Icon className="size-3.5" />
              ) : (
                <CircleXIcon className="size-3.5" />
              )}
              {check.timedOut ? gt`Timed out` : check.passed ? gt`Passed` : gt`Failed`}
            </span>
            {history && <span>{gt`Round ${{ round: check.round }}`}</span>}
            <code className="min-w-0 flex-1 basis-16">{check.name}</code>
            <span className="text-2xs text-muted-foreground tabular-nums">
              {gt`${{ duration: check.durationMs }} ms`} ·{" "}
              {gt`Exit ${{ code: check.exitCode ?? "–" }}`}
            </span>
            <ChevronDownIcon className="size-3.5 shrink-0 text-muted-foreground group-open/check:rotate-180" />
          </summary>
          <pre
            dir="ltr"
            className="mb-2 max-h-40 overflow-auto rounded-md bg-background px-2 py-1.5 font-mono text-2xs whitespace-pre-wrap wrap-anywhere"
          >
            {check.outputTail || gt`No output`}
          </pre>
        </details>
      ))}
    </div>
  );
}

function ReviewHistory({
  plan,
  review,
}: {
  plan: TaskPlan;
  review: ReturnType<typeof taskLoopReview>;
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const count = review.history.length + review.historyChecks.length;
  if (!count) return null;
  return (
    <details onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
        {gt`Previous rounds (${{ count }})`}
      </summary>
      {open && (
        <div className="mt-2 divide-y divide-border/50">
          <LocalChecks checks={review.historyChecks} history />
          <FindingHistory plan={plan} findings={review.history} />
        </div>
      )}
    </details>
  );
}

function ReviewBody({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { run } = plan;
  const code = run.statusReason.code;
  const waiting = run.phase === "awaiting_decision";
  const protectedTests = waiting && code === "test_protected";
  const review = taskLoopReview(run);
  const delivery =
    waiting && ["ready_to_commit", "push_failed", "gitee_remote_unavailable"].includes(code);
  const recover =
    waiting &&
    !run.deliveryReceipt &&
    [
      "review_timeout",
      "review_failed",
      "revision_conflict",
      "checks_unconfigured",
      "workspace_changed",
      "snapshot_incomplete",
      "commit_failed",
    ].includes(code);
  return (
    <div className="min-w-0 space-y-2 pt-2">
      {code === "checks_unconfigured" && (
        <p className="text-muted-foreground">
          {gt`Add a trusted test, typecheck, lint or check script in project settings.`}
        </p>
      )}
      {code === "snapshot_incomplete" && run.latestSnapshot?.incompleteReason && (
        <p className="text-muted-foreground">{run.latestSnapshot.incompleteReason}</p>
      )}
      {waiting && code === "circuit_breaker" && (
        <p className="text-muted-foreground">
          {review.checks.some((check) => !check.passed) && (
            <span className="me-2">{gt`Local checks still fail after automatic fixes.`}</span>
          )}
          {(review.resolved > 0 || review.blockers.length > 0) && (
            <span>{gt`Resolved: ${{ resolved: review.resolved }} · Still open: ${{ remaining: review.blockers.length }}`}</span>
          )}
        </p>
      )}
      {(protectedTests || !!run.protectionViolations?.length) && (
        <TestProtection plan={plan} active={protectedTests} />
      )}
      {(delivery || run.deliveryReceipt) && <DeliveryDetails run={run} review={review} />}
      <LocalChecks checks={review.checks} />
      <TaskLoopFindings plan={plan} review={review} />
      {recover && (
        <footer className="flex flex-wrap items-center gap-1.5">
          <Button size="compact" disabled={plan.busy} onClick={() => void plan.act("resume")}>
            <RefreshCwIcon />
            {gt`Check again`}
          </Button>
          {code === "review_failed" && (
            <ManagePresets environmentId={plan.threadRef.environmentId} />
          )}
          <PauseAction plan={plan} />
        </footer>
      )}
      {delivery && <DeliveryActions plan={plan} />}
      <ReviewHistory plan={plan} review={review} />
    </div>
  );
}

export function TaskLoopReviewCard() {
  const plan = use(TaskLoopPlanContext);
  const gt = useGT();
  const m = useMessages();
  if (!plan) return null;
  const { run } = plan;
  const { phase, statusReason } = run;
  if (
    !["checking", "reviewing", "awaiting_decision", "delivering", "completed"].includes(phase) &&
    !run.protectionViolations?.length &&
    !run.localChecks?.length &&
    !run.findings?.length &&
    !run.deliveryReceipt
  )
    return null;
  const protection = phase === "awaiting_decision" && statusReason.code === "test_protected";
  const done = phase === "completed" && !!run.deliveryReceipt;
  const circuit = phase === "awaiting_decision" && statusReason.code === "circuit_breaker";
  const Icon = protection
    ? ShieldAlertIcon
    : done
      ? CheckCircle2Icon
      : circuit
        ? PauseCircleIcon
        : phase === "checking"
          ? ClipboardCheckIcon
          : ListChecksIcon;
  const title = m(taskLoopReason[statusReason.code]);
  const heading = (
    <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1">
      <Icon
        className={cn(
          "size-4 shrink-0",
          protection
            ? "text-destructive-foreground"
            : circuit
              ? "text-warning-foreground"
              : done
                ? "text-success-foreground"
                : "text-task-loop-foreground",
        )}
      />
      <h3 className="min-w-0 flex-1 text-sm font-medium">
        {protection ? gt`Test protection` : title}
      </h3>
      {run.reviewerSelection && (phase === "reviewing" || !!run.findings?.length) && (
        <span className="max-w-[40%] truncate text-2xs text-muted-foreground">
          {run.reviewerSelection.model}
        </span>
      )}
      {done && <ChevronDownIcon className="size-3.5 group-open/receipt:rotate-180" />}
    </div>
  );
  const content = <ReviewBody key={run.latestSnapshot?.id ?? run.id} plan={plan} />;
  return (
    <div className="chat-content-lane min-w-0 py-2">
      <section
        ref={plan.reviewRef}
        tabIndex={-1}
        data-testid="task-loop-review"
        aria-label={title}
        className={cn(
          "min-w-0 scroll-mt-2 rounded-2xl border bg-card/70 px-3 py-3 text-xs leading-relaxed wrap-anywhere outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/50 sm:px-4",
          protection
            ? "border-destructive/30"
            : circuit
              ? "border-warning/40"
              : done
                ? "border-success/30"
                : "border-border/80",
        )}
      >
        {done ? (
          <details open className="group/receipt">
            <summary className="cursor-pointer list-none text-success-foreground">
              {heading}
            </summary>
            {content}
          </details>
        ) : (
          <>
            {heading}
            {protection && <p className="mt-1 text-muted-foreground">{title}</p>}
            {content}
          </>
        )}
      </section>
    </div>
  );
}
