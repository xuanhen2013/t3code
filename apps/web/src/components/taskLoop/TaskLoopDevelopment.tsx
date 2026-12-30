import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  taskLoopActivity,
  taskLoopPreview,
  type taskLoopDevelopment,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import { fileDisplayName, isAbsolutePath, workspaceRelativeFilePath } from "@t3tools/shared/path";
import { useGT, useMessages } from "gt-react";
import { ArrowUpRightIcon, CheckIcon, CircleIcon, XIcon } from "lucide-react";
import type { TaskLoopReviewReceipt } from "@t3tools/contracts/taskLoop";
import { use, type ReactNode } from "react";
import {
  useAssistantMessageText,
  useQuietThreadShell,
  useQuietThreadVisibleTurnItemsValue,
} from "~/state/entities";
import { HiddenThreadContext } from "../chat/backgroundThread";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { TaskPlan } from "./TaskLoopPlanState";
import { taskLoopReason } from "./taskLoopCopy";

type Development = ReturnType<typeof taskLoopDevelopment>;
type Child = Development["children"][number];

function LiveActivity({ plan, threadId }: { plan: TaskPlan; threadId: ThreadId }) {
  const gt = useGT();
  const hidden = use(HiddenThreadContext);
  const ref = hidden ? null : scopeThreadRef(plan.threadRef.environmentId, threadId);
  const shell = useQuietThreadShell(ref);
  const item = useQuietThreadVisibleTurnItemsValue(ref, taskLoopActivity);
  const reply = useAssistantMessageText(
    ref,
    item?.type === "assistant_message" ? item.id : undefined,
  );
  if (shell?.hasPendingApprovals) return gt`Needs approval`;
  if (shell?.hasPendingUserInput) return gt`Needs input`;
  const waiting = gt`Waiting for the model to respond…`;
  const last = shell?.source.latestVisibleMessage;
  if (!item) return (last?.role === "assistant" && taskLoopPreview(last.text)) || waiting;
  if (item.type === "assistant_message") return taskLoopPreview(reply) ?? waiting;
  if (item.type === "user_message") return waiting;
  if (item.status === "failed") return gt`Failed`;
  if (item.status === "interrupted" || item.status === "cancelled") return gt`Stopped`;
  const done = item.status === "completed";
  switch (item.type) {
    case "file_change": {
      const path = isAbsolutePath(item.fileName)
        ? (workspaceRelativeFilePath(item.fileName, shell?.worktreePath ?? plan.cwd) ??
          fileDisplayName(item.fileName))
        : item.fileName;
      const label = taskLoopPreview(path);
      if (!label) return gt`Working`;
      return done ? gt`Edited ${{ label }}` : gt`Editing ${{ label }}`;
    }
    case "command_execution":
      return done ? gt`Ran command` : (taskLoopPreview(item.description) ?? gt`Running command`);
    case "file_search":
      return done ? gt`Searched files` : gt`Searching files`;
    case "web_search":
      return done ? gt`Searched the web` : gt`Searching the web`;
    case "subagent":
      return (
        taskLoopPreview(done ? item.result : item.progress) ??
        (done ? gt`Completed` : gt`Running a subagent`)
      );
    case "dynamic_tool":
      return (
        <span className="flex min-w-0 items-baseline gap-x-2.5">
          <bdi className="truncate font-medium">{taskLoopPreview(item.toolName)}</bdi>
          <span>{done ? gt`Completed` : gt`Running`}</span>
        </span>
      );
    default:
      return waiting;
  }
}

function DevelopmentRow({
  plan,
  child,
  development,
}: {
  plan: TaskPlan;
  child?: Child;
  development: Development;
}) {
  const gt = useGT();
  const m = useMessages();
  const { run } = plan;
  const threadId = child?.executionThreadId ?? run.executionThreadId;
  const {
    phase,
    statusReason: { code },
  } = run;
  const status =
    child?.status ??
    (phase === "developing"
      ? "running"
      : !development.snapshot && (phase === "paused" || phase === "failed")
        ? phase
        : "completed");
  const violation = child?.scopeViolationPaths?.join(", ");
  const conflict = child?.conflicts?.join(", ");
  const issue = violation || conflict || status === "failed";
  const paths = child?.changedPaths ?? development.snapshot?.changedPaths;
  let detail;
  if (violation) detail = gt`Out of scope: ${{ paths: violation }}`;
  else if (conflict) detail = gt`Merge conflict: ${{ paths: conflict }}`;
  else if (status === "completed")
    detail = paths ? gt`Files changed: ${{ count: paths.length }}` : gt`Completed`;
  else if (status === "failed") detail = gt`Failed`;
  else if (status === "paused") detail = m(taskLoopReason.user_paused);
  else if (status === "cancelled") detail = gt`Cancelled`;
  else if (code === "preparing_workspace") detail = gt`Preparing a separate workspace…`;
  else if (status === "pending") detail = gt`Waiting`;
  return (
    <AgentRow
      plan={plan}
      threadId={threadId}
      name={child ? child.name : development.lead}
      title={child?.title}
      marker={!!child}
      status={status}
      issue={!!issue}
      detail={detail}
    />
  );
}

function AgentRow({
  plan,
  threadId,
  name,
  title,
  marker,
  status,
  issue,
  detail,
}: {
  plan: TaskPlan;
  threadId: ThreadId | null | undefined;
  name: string | null | undefined;
  title?: string | undefined;
  marker: boolean;
  status: string | null;
  issue: boolean;
  detail: ReactNode;
}) {
  const gt = useGT();
  const activity =
    detail ??
    (threadId ? (
      <LiveActivity plan={plan} threadId={threadId} />
    ) : (
      gt`Waiting for the model to respond…`
    ));
  return (
    <div className="flex min-w-0 items-center gap-2">
      {marker && (
        <span aria-hidden="true" className="flex w-3 shrink-0 justify-center">
          {issue ? (
            <XIcon className="size-3.5 text-destructive-foreground" />
          ) : status === "completed" || status === "succeeded" ? (
            <CheckIcon className="size-3.5 text-success-foreground" />
          ) : status === "running" ? (
            <span className="size-1.5 rounded-full bg-info" />
          ) : (
            <CircleIcon className="size-2" />
          )}
        </span>
      )}
      <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-3">
        <span className="flex min-w-0 max-w-full items-baseline gap-1.5">
          {title && (
            <SharedTooltipTrigger
              label={title}
              render={<span className="truncate font-medium text-foreground" />}
            >
              {title}
            </SharedTooltipTrigger>
          )}
          {name && <bdi className="max-w-full truncate">{name}</bdi>}
        </span>
        <span
          className={
            status === "skipped"
              ? "min-w-0 flex-1 basis-40 wrap-anywhere"
              : "min-w-0 flex-1 basis-40 truncate"
          }
        >
          {issue && typeof detail === "string" ? (
            <SharedTooltipTrigger
              label={detail}
              render={<span className="text-destructive-foreground" />}
            >
              {detail}
            </SharedTooltipTrigger>
          ) : (
            activity
          )}
        </span>
      </div>
      {threadId && (
        <Button
          size="compact"
          variant="ghost-muted"
          onClick={() => plan.onOpenExecutionThread(threadId)}
        >
          {gt`View activity`}
          <ArrowUpRightIcon aria-hidden="true" />
        </Button>
      )}
    </div>
  );
}

export function DevelopmentRows({
  plan,
  development,
}: {
  plan: TaskPlan;
  development: Development;
}) {
  const { children, parallel } = development;
  return (
    <div className="min-w-0 space-y-0.5">
      {children.map((child) => (
        <DevelopmentRow key={child.id} plan={plan} development={development} child={child} />
      ))}
      {!parallel && <DevelopmentRow plan={plan} development={development} />}
    </div>
  );
}

type Reviewer = Omit<TaskLoopReviewReceipt, "stage" | "status"> & {
  name: string;
  status: TaskLoopReviewReceipt["status"] | null;
  count?: number;
};

export function ReviewerRows({ plan, members }: { plan: TaskPlan; members: readonly Reviewer[] }) {
  const gt = useGT();
  return (
    <div className="min-w-0 space-y-0.5">
      {members.map(({ selection, name, status, threadId, skipReason, count }) => {
        let detail;
        if (status === "skipped") {
          switch (skipReason) {
            case "same_as_developer":
              detail = gt`Same as the developer model, skipped`;
              break;
            case "permission_denied":
              detail = gt`Permission denied, skipped`;
              break;
            case "provider_unavailable":
              detail = gt`Provider unavailable, skipped`;
              break;
            case "model_unavailable":
              detail = gt`Model unavailable, skipped`;
              break;
            default:
              detail = gt`Skipped`;
          }
        } else if (status === "timed_out") detail = gt`Timed out`;
        else if (status === "failed") detail = gt`Failed`;
        else if (count) detail = gt`Findings: ${{ count }}`;
        else if (status === "succeeded") detail = gt`Completed`;
        else if (!status) detail = gt`Waiting`;
        return (
          <AgentRow
            key={JSON.stringify(selection)}
            plan={plan}
            threadId={threadId}
            name={name}
            status={status}
            marker
            issue={status === "failed" || status === "timed_out"}
            detail={detail}
          />
        );
      })}
    </div>
  );
}
