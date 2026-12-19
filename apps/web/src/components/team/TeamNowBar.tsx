import { msg } from "gt-react";
import { lazy, Suspense } from "react";
import type { MessageResolver } from "../../i18n/messages";
import type { ThreadNowItem } from "../chat/ThreadNow";
import { exhaustedNodes, type TeamControls } from "./teamControls";

const TeamPill = lazy(() => import("./TeamPill"));
export function teamNowItem(controls: TeamControls, m: MessageResolver): ThreadNowItem {
  return {
    id: "team:" + controls.run.teamId,
    pill: true,
    icon: null,
    title: (
      <Suspense fallback={m(msg("Team Studio"))}>
        <TeamPill controls={controls} />
      </Suspense>
    ),
  };
}
export function teamAttentionNowItem(
  controls: TeamControls,
  m: MessageResolver,
): (ThreadNowItem & { waitingLabel: string }) | null {
  const { run } = controls;
  const conflict = run.status === "paused_conflict";
  const dirty = run.status === "paused_dirty_parent";
  const count =
    run.pendingActions.length +
    run.pendingWorkerRequests.length +
    exhaustedNodes(run).length +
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
    icon: null,
    pill: true,
    title: (
      <Suspense fallback={title}>
        <TeamPill controls={controls} attention={title} count={count} />
      </Suspense>
    ),
    waitingLabel: m(msg("Team waiting")),
  };
}
