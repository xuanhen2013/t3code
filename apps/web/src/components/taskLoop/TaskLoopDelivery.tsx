import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import type { taskLoopReview } from "@t3tools/client-runtime/state/taskLoopPresentation";
import { useGT } from "gt-react";
import {
  CheckIcon,
  CopyIcon,
  GitBranchIcon,
  GitCommitHorizontalIcon,
  UploadIcon,
} from "lucide-react";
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
      variant={short ? "ghost" : "outline"}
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
  const checks = review.checks;
  const ignored = review.history.filter((item) => item.disposition === "ignore").length;
  const falsePositives = review.history.filter(
    (item) => item.disposition === "false_positive",
  ).length;
  return (
    <div className="space-y-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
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
        {receipt?.pushedRemote && (
          <span className="inline-flex min-w-0 items-center gap-1">
            <UploadIcon className="size-3.5 shrink-0" />
            <code>{receipt.pushedRemote}</code>
          </span>
        )}
        {run.latestSnapshot && (
          <span>{gt`Files changed: ${{ count: run.latestSnapshot.changedPaths.length }}`}</span>
        )}
      </div>
      <div className="flex flex-wrap gap-x-3 gap-y-0.5 text-muted-foreground tabular-nums">
        <span>{gt`Checks passed: ${{ passed: checks.filter((item) => item.passed).length }}/${{ total: checks.length }}`}</span>
        <span>{gt`Resolved: ${{ count: review.resolved }}`}</span>
        <span>{gt`Ignored: ${{ count: ignored }}`}</span>
        <span>{gt`False positives: ${{ count: falsePositives }}`}</span>
      </div>
      {run.phase === "completed" && receipt?.prSummaryMarkdown && (
        <CopyValue value={receipt.prSummaryMarkdown} label={gt`Copy PR / Gitee summary`} />
      )}
    </div>
  );
}

export function DeliveryActions({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { run, busy, act } = plan;
  const code = run.statusReason.code;
  const retry = code === "push_failed";
  const push = retry || (code === "ready_to_commit" && run.config.deliveryTarget === "gitee_push");
  const confirm = (action: "commit_now" | "commit_and_push" | "stop_here") =>
    void act({ kind: "confirm_delivery", action });
  return (
    <footer className="flex flex-wrap gap-1.5">
      <Button
        size="xs-multiline"
        className="max-w-full"
        disabled={busy}
        variant={retry ? "outline" : "default"}
        onClick={() => confirm("commit_now")}
      >
        <GitCommitHorizontalIcon />
        {retry ? gt`Keep the local commit and finish` : gt`Confirm local commit`}
      </Button>
      {push && (
        <Button
          size="xs-multiline"
          className="max-w-full"
          disabled={busy}
          variant={retry ? "default" : "outline"}
          onClick={() => confirm("commit_and_push")}
        >
          <UploadIcon />
          {retry ? gt`Retry push to Gitee` : gt`Commit and push to Gitee`}
        </Button>
      )}
      <Button
        size="xs-multiline"
        className="max-w-full"
        variant="ghost-muted"
        disabled={busy}
        onClick={() => confirm("stop_here")}
      >
        {retry ? gt`Stop here` : gt`Stop without committing`}
      </Button>
    </footer>
  );
}
