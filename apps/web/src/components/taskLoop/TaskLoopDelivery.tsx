import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import type { taskLoopReview } from "@t3tools/client-runtime/state/taskLoopPresentation";
import { useGT } from "gt-react";
import { CheckIcon, CopyIcon, GitBranchIcon } from "lucide-react";
import { useCopyToClipboard } from "~/hooks/useCopyToClipboard";
import { Button } from "../ui/button";
import { toastManager } from "../ui/toast";
import type { TaskPlan } from "./TaskLoopPlanState";

function CopyValue({ value, label, short }: { value: string; label: string; short?: boolean }) {
  const gt = useGT();
  const { isCopied, copyToClipboard } = useCopyToClipboard({
    onError: () =>
      toastManager.add({ type: "error", title: gt`Failed to copy text to the clipboard.` }),
  });
  const feedback = isCopied ? gt`Copied` : label;
  return (
    <Button
      variant={short ? "ghost-muted" : "secondary"}
      size={short ? "compact" : "xs-multiline"}
      className="max-w-full"
      title={short ? value : feedback}
      aria-label={feedback}
      onClick={() => copyToClipboard(value)}
    >
      {short && <code>{value.slice(0, 8)}</code>}
      {isCopied ? <CheckIcon /> : <CopyIcon />}
      {!short && <span aria-live="polite">{feedback}</span>}
    </Button>
  );
}

export function DeliveryDetails({
  run,
  review,
}: {
  run: TaskLoopRun;
  review: ReturnType<typeof taskLoopReview>;
}) {
  const gt = useGT();
  const receipt = run.deliveryReceipt;
  const branch = receipt?.branch ?? run.branch;
  const { checks, history } = review;
  const ignored = history.some(
    (item) => item.snapshotId === run.latestSnapshot?.id && item.disposition === "ignore",
  );
  const independent =
    run.reviewerSelection &&
    run.developerSelection &&
    run.reviewerSelection.model !== run.developerSelection.model;
  const summary = [
    checks.length
      ? gt`Checks passed: ${{ passed: checks.filter((item) => item.passed).length }}/${{ total: checks.length }}`
      : null,
    receipt && run.reviewerSelection
      ? ignored
        ? gt`Delivered with accepted issues`
        : independent
          ? gt`Independent review passed`
          : gt`Review passed`
      : null,
    run.latestSnapshot
      ? gt`Files changed: ${{ count: run.latestSnapshot.changedPaths.length }}`
      : null,
  ].filter((value) => value !== null);
  const copySummary =
    receipt?.prSummaryMarkdown ??
    (receipt
      ? [run.card?.title, branch, receipt.commitSha, ...summary].filter(Boolean).join("\n")
      : null);
  return (
    <>
      {(branch || receipt?.commitSha) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-2">
          {branch && (
            <span className="inline-flex min-w-0 items-center gap-1">
              <span className="sr-only">{gt`Branch`}</span>
              <GitBranchIcon className="size-3.5 shrink-0 text-muted-foreground" />
              <code>{branch}</code>
            </span>
          )}
          {receipt?.commitSha && (
            <CopyValue short value={receipt.commitSha} label={gt`Copy commit SHA`} />
          )}
        </div>
      )}
      {!!summary.length && (
        <p className="flex flex-wrap items-center gap-x-3 text-muted-foreground tabular-nums">
          {summary.map((item) => (
            <span key={item}>{item}</span>
          ))}
        </p>
      )}
      {copySummary && <CopyValue value={copySummary} label={gt`Copy PR / Gitee summary`} />}
    </>
  );
}

export function DeliveryActions({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { run, busy, act } = plan;
  const code = run.statusReason.code;
  const retry = code === "push_failed";
  const existing = run.latestSnapshot?.matchesHead;
  const push = retry || (code === "ready_to_commit" && run.config.deliveryTarget === "gitee_push");
  const confirm = (action: "commit_now" | "commit_and_push" | "stop_here") =>
    void act({ kind: "confirm_delivery", action });
  return (
    <footer className="flex flex-wrap gap-1.5">
      <Button
        size="xs-multiline"
        className="max-w-full"
        disabled={busy}
        onClick={() => confirm(push ? "commit_and_push" : "commit_now")}
      >
        {retry
          ? gt`Retry push to Gitee`
          : existing
            ? push
              ? gt`Push branch to Gitee`
              : gt`Keep the local commit and finish`
            : push
              ? gt`Commit and push to Gitee`
              : gt`Confirm local commit`}
      </Button>
      <Button
        size="xs-multiline"
        className="max-w-full"
        variant="ghost-muted"
        disabled={busy}
        onClick={() => confirm(push ? "commit_now" : "stop_here")}
      >
        {retry || (existing && push)
          ? gt`Keep the local commit and finish`
          : push
            ? gt`Confirm local commit`
            : gt`Stop without committing`}
      </Button>
    </footer>
  );
}
