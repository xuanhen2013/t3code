import { useAtomValue } from "@effect/atom-react";
import type { TeamPendingAction, TeamSnapshot } from "@t3tools/contracts";
import { msg, useGT } from "gt-react";
import { ShieldQuestionIcon, UsersIcon } from "lucide-react";
import type { MessageResolver } from "../../i18n/messages";
import { serverEnvironment } from "../../state/server";
import { useThreadNowDisclosure, type ThreadNowItem } from "../chat/ThreadNow";
import { Button, InlineButton } from "../ui/button";
import { TeamRecovery, TeamRunInspectorPanel, type TeamControls } from "./TeamRunInspectorPanel";

function Disclosure({ attention = false }: { attention?: boolean }) {
  const { open, setOpen, panelId } = useThreadNowDisclosure();
  const gt = useGT();
  return (
    <InlineButton aria-expanded={open} aria-controls={panelId} onClick={() => setOpen(!open)}>
      {open ? gt`Hide` : attention ? gt`Review` : gt`Inspect`}
    </InlineButton>
  );
}

function RunActions({ run, onCommand, canOperate }: TeamControls) {
  const gt = useGT();
  const paused = run.status === "paused";
  return (
    <>
      <Disclosure />
      {canOperate ? (
        <>
          {paused || !run.status.startsWith("paused") ? (
            <InlineButton onClick={() => onCommand({ type: paused ? "resume" : "pause" })}>
              {paused ? gt`Resume` : gt`Pause`}
            </InlineButton>
          ) : null}
          <InlineButton
            tone="destructive"
            onClick={() => onCommand({ type: "cancel" })}
          >{gt`Stop`}</InlineButton>
        </>
      ) : null}
    </>
  );
}

export function teamNowItem(controls: TeamControls, m: MessageResolver): ThreadNowItem {
  const { run } = controls;
  const phases = run.dag.phases;
  const index = phases.findIndex((phase) =>
    phase.nodes.some((node) => {
      const state = run.nodeStates[node.id];
      return !state || (state.status !== "succeeded" && state.status !== "skipped");
    }),
  );
  const active = Object.values(run.nodeStates).filter((state) => state.status === "running").length;
  const phase = phases.length
    ? m(
        msg`Phase ${{ current: index === -1 ? phases.length : index + 1 }}/${{ total: phases.length }}`,
      )
    : m(msg("Planning"));
  const status = run.status.startsWith("paused")
    ? m(msg("Paused"))
    : run.status === "merging"
      ? m(msg("Merging"))
      : run.status === "verifying"
        ? m(msg("Verifying"))
        : m(msg`${{ active }} active`);
  return {
    id: "team:" + run.teamId,
    icon: <UsersIcon />,
    title: (
      <>
        {phase} · V{run.reqVersion} · {status}
      </>
    ),
    description: phases[index]?.title,
    actions: <RunActions {...controls} />,
    details: <TeamRunInspectorPanel {...controls} />,
  };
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
  return (
    <div className="min-w-0 space-y-2">
      {action.kind === "gate_command" ? (
        <pre dir="ltr" className="overflow-x-auto rounded-md bg-muted p-2 font-mono whitespace-pre">
          {JSON.stringify([action.executable, ...action.args])}
          {"\n"}
          {gt`Working directory`} · {action.cwd}
        </pre>
      ) : (
        <>
          <p>{gt`Publish to the parent checkout`}</p>
          <pre className="overflow-auto font-mono whitespace-pre">
            {action.repositories
              ?.map((repo) =>
                [repo.root, repo.baseHeadSha, repo.integratedSha, ...repo.dirtyParentFiles].join(
                  "\n",
                ),
              )
              .join("\n") ?? action.dirtyParentFiles.join("\n")}
          </pre>
        </>
      )}
      <p>{gt`Approval applies only to this action and digest for this team run.`}</p>
      <pre className="overflow-x-auto font-mono whitespace-pre">
        {kind} · {digest}
      </pre>
      <div className="flex items-center gap-2">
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
        {!canApprove ? (
          <span className="text-muted-foreground">
            {kind === "gate_command"
              ? gt`Terminal permission required`
              : gt`Source control write permission required`}
          </span>
        ) : null}
      </div>
    </div>
  );
}

function exhaustedNodes(run: TeamSnapshot) {
  return run.status !== "paused"
    ? []
    : run.dag.phases.flatMap((phase) =>
        phase.nodes.filter((node) => {
          const state = run.nodeStates[node.id];
          if (!state || (state.status !== "failed" && state.status !== "blocked")) return false;
          const max = node.kind === "gate" ? node.onFailure?.maxReworks : (node.maxReworks ?? 2);
          return max !== undefined && state.reworkCount >= max;
        }),
      );
}

function AttentionDetails({
  controls,
  exhausted,
}: {
  controls: TeamControls;
  exhausted: ReturnType<typeof exhaustedNodes>;
}) {
  const { open, panelId } = useThreadNowDisclosure();
  const gt = useGT();
  if (!open) return null;
  const { run } = controls;
  return (
    <div
      id={panelId}
      className="mb-2 max-h-[50dvh] space-y-3 overflow-auto rounded-xl border p-3 text-xs"
    >
      {run.pendingActions.map((action) => (
        <ActionApproval key={action.actionId + action.digest} action={action} controls={controls} />
      ))}
      {run.pendingWorkerRequests.map((request) => (
        <div
          key={JSON.stringify([request.childThreadId, request.requestId])}
          className="flex items-center gap-2"
        >
          <span>{request.kind === "user_input" ? gt`Worker question` : gt`Worker approval`}</span>
          <InlineButton onClick={() => controls.onOpenWorker(request.childThreadId)}>
            {run.dag.phases
              .flatMap((phase) => phase.nodes)
              .find((node) => run.nodeStates[node.id]?.childThreadId === request.childThreadId)
              ?.title ?? gt`Open worker`}
          </InlineButton>
        </div>
      ))}
      {run.status === "paused_conflict" || run.status === "paused_dirty_parent" ? (
        <TeamRecovery {...controls} />
      ) : null}
      {exhausted.map((node) => (
        <div className="flex items-center gap-2" key={node.id}>
          {gt`Rework limit reached`} · {node.title}
          <InlineButton
            disabled={!controls.canOperate}
            onClick={() =>
              controls.onCommand({
                type: "retry",
                target: node.kind === "gate" ? "gate" : "node",
                nodeId: node.id,
              })
            }
          >
            {gt`Retry`}
          </InlineButton>
        </div>
      ))}
    </div>
  );
}

export function teamAttentionNowItem(
  controls: TeamControls,
  m: MessageResolver,
): (ThreadNowItem & { waitingLabel: string }) | null {
  const { run } = controls;
  const exhausted = exhaustedNodes(run);
  const conflict = run.status === "paused_conflict";
  const dirty = run.status === "paused_dirty_parent";
  const count =
    run.pendingActions.length +
    run.pendingWorkerRequests.length +
    exhausted.length +
    Number(conflict || dirty);
  if (!count) return null;
  const action = run.pendingActions[0];
  const request = run.pendingWorkerRequests[0];
  const title = action
    ? action.kind === "gate_command"
      ? m(msg("Review gate command"))
      : m(msg("Review publish"))
    : request
      ? request.kind === "user_input"
        ? m(msg("Worker question"))
        : m(msg("Worker approval"))
      : conflict
        ? m(msg("Merge conflict"))
        : dirty
          ? m(msg("Parent checkout has changes"))
          : m(msg("Rework limit reached"));
  return {
    id: "team-attention:" + run.teamId + ":" + (action?.digest ?? request?.requestId ?? run.status),
    icon: <ShieldQuestionIcon className="text-info-foreground" />,
    title,
    description: count > 1 ? m(msg`+${{ more: count - 1 }} more awaiting action`) : null,
    waitingLabel: m(msg("Team waiting")),
    actions: <Disclosure attention />,
    details: <AttentionDetails controls={controls} exhausted={exhausted} />,
  };
}
