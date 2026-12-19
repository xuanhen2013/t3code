import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  atomCommandFailureMessage,
  isAtomCommandInterrupted,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { isTeamTerminal } from "@t3tools/client-runtime/team";
import {
  AuthOrchestrationReadScope,
  type OrchestrationV2PendingBackgroundTask,
  type ScopedThreadRef,
  type TeamCommand,
  type TeamSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useMessages, type M } from "gt-react";
import { useState } from "react";
import { openSideThread } from "../../lib/sideChatPane";
import { newMessageId } from "../../lib/utils";
import { environmentSummaries } from "../../state/presentation";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { buildThreadRouteParams } from "../../threadRoutes";
import { toastManager } from "../ui/toast";
import type { ThreadNowItem } from "../chat/ThreadNow";
import { teamAttentionNowItem, teamNowItem } from "./TeamNowBar";

type TeamIntent = Extract<TeamCommand, { type: "change" }>["intent"];

export function nonTeamTasks(
  tasks: readonly OrchestrationV2PendingBackgroundTask[],
  run: TeamSnapshot | null,
) {
  if (!run || !tasks.length) return tasks;
  const children = new Set(Object.values(run.nodeStates).map((node) => node.childThreadId));
  const prefix = "team/" + run.teamId + "/";
  return tasks.filter(
    (task) =>
      !task.taskId.startsWith(prefix) &&
      (!task.sourceThreadId || !children.has(task.sourceThreadId)) &&
      (task.kind !== "subagent" || !task.childThreadId || !children.has(task.childThreadId)),
  );
}

export function resolveTeamAttention(
  unresponsive: boolean,
  stop: ThreadNowItem | null,
  team: ThreadNowItem | null,
  work: ThreadNowItem | null,
  child: ThreadNowItem | null,
) {
  return unresponsive ? stop : (team ?? work ?? child);
}

export function useTeamThread(ref: ScopedThreadRef | null) {
  const canRead = useEnvironmentScope(ref?.environmentId ?? null, AuthOrchestrationReadScope);
  const connected = useAtomValue(
    environmentSummaries.connectedEnvironmentIdsAtom,
    (ids) => ref !== null && ids.includes(ref.environmentId),
  );
  const result = useAtomValue(serverEnvironment.team.threadAtom(canRead ? ref : null));
  const state = result?._tag === "Success" ? result.value : null;
  const run = state?.activeRun;
  return {
    state,
    loading: connected && (result === undefined || result?._tag === "Initial"),
    detailLoading: connected && result?._tag === "Initial",
    activeTeamRun: run && !isTeamTerminal(run.status) ? run : null,
  };
}

export function useTeamWorker(
  parentRef: ScopedThreadRef | null,
  threadId: ThreadId | null,
  flagged: boolean,
) {
  const { activeTeamRun, loading } = useTeamThread(parentRef);
  const node =
    threadId && activeTeamRun
      ? Object.values(activeTeamRun.nodeStates).find((item) => item.childThreadId === threadId)
      : null;
  const teamWorker = parentRef !== null && (flagged || Boolean(node));
  const teamManaged =
    teamWorker &&
    (loading ||
      node?.status === "running" ||
      activeTeamRun?.pendingWorkerRequests.some((request) => request.childThreadId === threadId) ===
        true);
  // Archived attempts no longer appear in activeRun. The server gives each worker a run-scoped ID.
  const teamId =
    teamWorker && threadId
      ? (/^team\/([^/]+)\/[^/]+\/\d+\/thread$/.exec(threadId)?.[1] ??
        (node ? activeTeamRun?.teamId : null))
      : null;
  return { teamWorker, teamManaged, activeTeamRun, teamId };
}

export function useOpenTeamWorker(activeThreadRef: ScopedThreadRef | null) {
  const navigate = useNavigate();
  return (childThreadId: ThreadId) => {
    if (!activeThreadRef) return;
    openSideThread({
      threadRef: scopeThreadRef(activeThreadRef.environmentId, childThreadId),
      panelRef: activeThreadRef,
      intent: "panel",
      navigate: (ref) =>
        void navigate({
          to: "/$environmentId/$threadId",
          params: buildThreadRouteParams(ref),
        }),
    });
  };
}

export function reportTeamFailure(result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    toastManager.add({
      type: "error",
      title: m(msg("Team request failed.")),
      description: atomCommandFailureMessage(result, m),
    });
  }
}

export function useTeamLifecycle(activeThreadRef: ScopedThreadRef | null) {
  const thread = useTeamThread(activeThreadRef);
  const run = thread.activeTeamRun;
  const anchor = useAtomValue(
    serverEnvironment.team.anchorAtom(thread.state ? activeThreadRef : null),
  );
  const [intent, setIntent] = useState<{ key: string; value: TeamIntent } | null>(null);
  const intentKey = run ? JSON.stringify([activeThreadRef?.environmentId, run.teamId]) : "";
  const m = useMessages();
  const controls = useTeamControls(activeThreadRef, run);
  return {
    loading: thread.loading,
    detailLoading: thread.detailLoading,
    activeTeamRun: run,
    timeline: thread.state
      ? { proposals: thread.state.proposals, archivedRuns: thread.state.archivedRuns, anchor }
      : null,
    intent: run
      ? {
          value: intent?.key === intentKey ? intent.value : ("auto" as const),
          onChange: (value: TeamIntent) => setIntent({ key: intentKey, value }),
        }
      : undefined,
    now: controls ? teamNowItem(controls, m) : null,
    attention: controls ? teamAttentionNowItem(controls, m) : null,
  };
}

export function useTeamControls(activeThreadRef: ScopedThreadRef | null, run: TeamSnapshot | null) {
  const onOpenWorker = useOpenTeamWorker(activeThreadRef);
  const m = useMessages();
  const send = useAtomCommand(serverEnvironment.team.command, { reportFailure: false });
  const canOperate = useAtomValue(
    serverEnvironment.team.command.permissionAtom(activeThreadRef?.environmentId ?? null),
  );
  return run && activeThreadRef
    ? {
        run,
        environmentId: activeThreadRef.environmentId,
        canOperate,
        onOpenWorker,
        onCommand: (command: TeamCommand) => {
          void send({
            environmentId: activeThreadRef.environmentId,
            input: {
              threadId: run.parentThreadId,
              teamId: run.teamId,
              expectedRevision: run.revision,
              requestId: newMessageId(),
              command,
            },
          }).then((result) => reportTeamFailure(result, m));
        },
      }
    : null;
}
