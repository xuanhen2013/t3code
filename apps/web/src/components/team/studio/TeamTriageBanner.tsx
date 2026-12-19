import { useAtomValue } from "@effect/atom-react";
import type { TeamPendingAction } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  FileWarningIcon,
  FolderIcon,
  MergeIcon,
  MessageCircleQuestionIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  TerminalIcon,
} from "lucide-react";
import { useOpenInPreferredEditor } from "../../../editorPreferences";
import { serverEnvironment } from "../../../state/server";
import { ShellCommandBlock } from "../../chat/ShellCommandBlock";
import { Badge } from "../../ui/badge";
import { Button, InlineButton } from "../../ui/button";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { toastManager } from "../../ui/toast";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../../ui/tooltip";
import { exhaustedNodes, type TeamControls } from "../teamControls";
import { formatGateCommand } from "../teamPresentation";

export function TeamRecovery({ run, environmentId, canOperate, onCommand }: TeamControls) {
  const gt = useGT();
  const editors =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.availableEditors ?? [];
  const open = useOpenInPreferredEditor(environmentId, editors);
  const conflict = run.status === "paused_conflict";
  const path = run.integration?.worktreePath;
  if (!conflict && run.status !== "paused_dirty_parent") return null;
  const files = conflict ? run.integration?.conflictedFiles : run.integration?.dirtyParentFiles;
  return (
    <div className="space-y-2 p-3">
      <p className="flex items-center gap-1.5 font-medium text-warning-foreground">
        <MergeIcon className="size-4" />
        {conflict ? gt`Merge conflict` : gt`Parent checkout has changes`}
      </p>
      {path ? <code className="block break-all">{path}</code> : null}
      <FileList files={files ?? []} />
      <div className="flex flex-wrap gap-2">
        {conflict ? (
          <>
            <Button
              size="xs"
              disabled={!canOperate}
              onClick={() => onCommand({ type: "resolveConflict", strategy: "coder" })}
            >{gt`Retry with coder`}</Button>
            {path ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canOperate || !editors.length}
                onClick={async () => {
                  const result = await open(path, { exactPath: true });
                  if (result._tag === "Failure")
                    toastManager.add({ type: "error", title: gt`Could not open worktree` });
                }}
              >{gt`Open conflict worktree`}</Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate}
              onClick={() => onCommand({ type: "resolveConflict", strategy: "manual" })}
            >{gt`Check resolution`}</Button>
          </>
        ) : (
          <Button
            size="xs"
            disabled={!canOperate}
            onClick={() => onCommand({ type: "retry", target: "publish" })}
          >{gt`Retry publish`}</Button>
        )}
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate}
          onClick={() => onCommand({ type: "skipPublish" })}
        >{gt`Skip publish`}</Button>
      </div>
    </div>
  );
}

function FileList({ files }: { files: readonly string[] }) {
  return files.length ? (
    <div className="max-h-32 space-y-1 overflow-auto rounded-md border bg-muted/30 p-2">
      {files.map((file) => (
        <div key={file} className="flex items-start gap-1.5">
          <FileWarningIcon className="size-3.5 shrink-0 text-warning-foreground" />
          <code className="break-all">{file}</code>
        </div>
      ))}
    </div>
  ) : null;
}
export function RevisionPair({
  baseHeadSha,
  integratedSha,
}: {
  baseHeadSha: string;
  integratedSha: string | null;
}) {
  return (
    <span
      dir="ltr"
      className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground"
    >
      <SharedTooltipTrigger render={<span />} label={baseHeadSha}>
        {baseHeadSha.slice(0, 10)}
      </SharedTooltipTrigger>
      {integratedSha && (
        <>
          →
          <SharedTooltipTrigger render={<span className="text-foreground" />} label={integratedSha}>
            {integratedSha.slice(0, 10)}
          </SharedTooltipTrigger>
        </>
      )}
    </span>
  );
}

function ActionApproval({
  action,
  controls,
}: {
  action: TeamPendingAction;
  controls: TeamControls;
}) {
  const { run, environmentId, canOperate, onCommand } = controls;
  const gt = useGT();
  const { actionId, kind, digest } = action;
  const approve = { type: "approveAction" as const, actionId, kind, digest };
  const canApprove = useAtomValue(
    serverEnvironment.team.command.permissionAtom(environmentId, {
      threadId: run.parentThreadId,
      teamId: run.teamId,
      requestId: actionId,
      expectedRevision: run.revision,
      command: approve,
    }),
  );
  const directories = {
    integration: gt`Integration worktree`,
    parent: gt`Parent checkout`,
    worktree: gt`Worker worktree`,
  };
  return (
    <div className="min-w-0 space-y-2 p-3">
      <div className="flex flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 font-medium">
          {kind === "gate_command" ? (
            <>
              <TerminalIcon className="size-4" />
              {gt`Review gate command`}
            </>
          ) : (
            <>
              <MergeIcon className="size-4" />
              {gt`Publish to the parent checkout`}
            </>
          )}
        </span>
        <Tooltip>
          <TooltipTrigger render={<Button variant="ghost-muted" size="xs" />}>
            <ShieldCheckIcon />
            {gt`One-time approval`}
          </TooltipTrigger>
          <TooltipPopup>
            <div className="max-w-72">
              {gt`Approval applies only to this action and digest for this team run.`}
              <code className="mt-1 block break-all">{digest}</code>
            </div>
          </TooltipPopup>
        </Tooltip>
      </div>
      {action.kind === "gate_command" ? (
        <>
          <div dir="ltr">
            <ShellCommandBlock command={formatGateCommand(action)}>{null}</ShellCommandBlock>
          </div>
          <Badge variant="outline">
            <FolderIcon />
            {gt`Working directory`} · {directories[action.cwd]}
          </Badge>
        </>
      ) : action.repositories?.length ? (
        action.repositories.map((repo) => (
          <div key={repo.root} className="space-y-2">
            <div className="flex flex-wrap items-center gap-2">
              <code className="break-all">{repo.root}</code>
              <RevisionPair {...repo} />
              {repo.published && <Badge variant="success">{gt`Published`}</Badge>}
            </div>
            <FileList files={repo.dirtyParentFiles} />
          </div>
        ))
      ) : (
        <>
          {run.integration && <RevisionPair {...run.integration} />}
          <FileList files={action.dirtyParentFiles} />
        </>
      )}
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          disabled={!canOperate || !canApprove}
          onClick={() => onCommand(approve)}
        >{gt`Approve`}</Button>
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate}
          onClick={() => onCommand({ type: "rejectAction", actionId, kind })}
        >{gt`Reject`}</Button>
        {!canApprove && (
          <span className="text-muted-foreground">
            {kind === "gate_command"
              ? gt`Terminal permission required`
              : gt`Source control write permission required`}
          </span>
        )}
      </div>
    </div>
  );
}
export default function TeamTriageBanner(controls: TeamControls) {
  const { run } = controls;
  const gt = useGT();
  const exhausted = exhaustedNodes(run);
  const recovering = run.status === "paused_conflict" || run.status === "paused_dirty_parent";
  if (
    !run.pendingActions.length &&
    !run.pendingWorkerRequests.length &&
    !recovering &&
    !exhausted.length
  )
    return null;
  const nodes = run.dag.phases.flatMap((phase) => phase.nodes);
  return (
    <section
      aria-label={gt`Needs attention`}
      className="divide-y overflow-hidden rounded-xl border border-warning/30 bg-warning/5 text-xs shadow-xs"
    >
      {run.pendingActions.map((action) => (
        <ActionApproval key={action.actionId + action.digest} action={action} controls={controls} />
      ))}
      {run.pendingWorkerRequests.map((request) => (
        <div
          key={request.childThreadId + ":" + request.requestId}
          className="flex flex-wrap items-center gap-2 p-3"
        >
          <MessageCircleQuestionIcon className="size-4 text-warning-foreground" />
          <span className="font-medium">
            {request.kind === "user_input" ? gt`Worker question` : gt`Worker approval`}
          </span>
          <span className="me-auto break-words text-muted-foreground">
            {
              nodes.find((node) => run.nodeStates[node.id]?.childThreadId === request.childThreadId)
                ?.title
            }
          </span>
          <InlineButton onClick={() => controls.onOpenWorker(request.childThreadId)}>
            {gt`Open worker thread`}
            <ArrowUpRightIcon />
          </InlineButton>
        </div>
      ))}
      {recovering && <TeamRecovery {...controls} />}
      {exhausted.map((node) => (
        <div key={node.id} className="flex flex-wrap items-center gap-2 p-3">
          <RotateCcwIcon className="size-4 text-warning-foreground" />
          {gt`Rework limit reached`}
          <span className="me-auto text-muted-foreground">{node.title}</span>
          <Button
            size="xs"
            variant="outline"
            disabled={!controls.canOperate}
            onClick={() =>
              controls.onCommand({
                type: "retry",
                target: node.kind === "gate" ? "gate" : "node",
                nodeId: node.id,
              })
            }
          >{gt`Retry`}</Button>
        </div>
      ))}
    </section>
  );
}
