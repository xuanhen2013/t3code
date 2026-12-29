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
import { use } from "react";
import { cn } from "~/lib/utils";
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
      return [taskLoopPreview(item.toolName), done ? gt`Completed` : gt`Running`]
        .filter(Boolean)
        .join(" · ");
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
  const viewing = !!threadId && plan.activeExecutionThreadId === threadId;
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
  else if (threadId) detail = <LiveActivity plan={plan} threadId={threadId} />;
  else detail = gt`Waiting for the model to respond…`;
  const name = child ? child.name : development.lead;
  return (
    <div
      className={cn(
        "flex min-w-0 items-center gap-2",
        viewing && "-ms-1.5 rounded-md bg-info/8 ps-1.5",
      )}
    >
      {child && (
        <span aria-hidden="true" className="flex w-3 shrink-0 justify-center">
          {issue ? (
            <XIcon className="size-3.5 text-destructive-foreground" />
          ) : status === "completed" ? (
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
          {child && (
            <SharedTooltipTrigger
              label={child.title}
              render={<span className="truncate font-medium text-foreground" />}
            >
              {child.title}
            </SharedTooltipTrigger>
          )}
          {name && <bdi className="max-w-full truncate">{name}</bdi>}
        </span>
        <span className="min-w-0 flex-1 basis-40 truncate">
          {issue && typeof detail === "string" ? (
            <SharedTooltipTrigger
              label={detail}
              render={<span className="text-destructive-foreground" />}
            >
              {detail}
            </SharedTooltipTrigger>
          ) : (
            detail
          )}
        </span>
      </div>
      {threadId && (
        <Button
          size="compact"
          variant={viewing ? "secondary" : "ghost-muted"}
          aria-current={viewing ? "true" : undefined}
          onClick={() => plan.onOpenExecutionThread(threadId)}
        >
          {viewing
            ? gt({ context: "currently viewing the execution thread" })`Viewing`
            : gt`View activity`}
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
