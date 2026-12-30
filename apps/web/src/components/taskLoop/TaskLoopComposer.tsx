import {
  taskLoopAcceptsGuidance,
  taskLoopReview,
  taskLoopReviewResponse,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useGT, useMessages } from "gt-react";
import { use, useState } from "react";
import {
  type DraftId,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { draftSendGroup } from "~/lib/draftThreadGroup";
import { randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import type { Thread } from "~/types";
import { toastManager } from "../ui/toast";
import { TaskLoopMenu, type Recipe } from "./TaskLoopRecipe";
import {
  TaskLoopPlanContext,
  TaskLoopRefreshingContext,
  useTaskLoopChallenge,
} from "./TaskLoopPlanState";
import { taskLoopStartAction, type TaskLoopAction } from "./taskLoop.logic";
import { taskLoopFailure, taskLoopReason } from "./taskLoopCopy";

export interface TaskLoopEntry {
  recipe: Recipe;
  turns: number;
  reviewOrigin: "working_tree" | "branch" | null;
}

export function useTaskLoopReply(enabled: boolean) {
  const plan = use(TaskLoopPlanContext);
  const gt = useGT();
  const m = useMessages();
  if (!enabled || !plan || !taskLoopAcceptsGuidance(plan.run)) return null;
  const { run, choices, threadRef, act, busy } = plan;
  return {
    busy,
    placeholder:
      run.statusReason.code === "circuit_breaker"
        ? gt`Tell the developer what to change next, then send…`
        : taskLoopReview(run).blockers.some((item) => item.kind === "decision")
          ? gt`Add a note, then send to fix with your choice…`
          : gt`Add a note, then send to fix these issues…`,
    submit: (prompt: string, hasAttachments: boolean) => {
      if (busy) return false;
      if (hasAttachments) {
        toastManager.add({ type: "info", title: gt`Remove attachments to send text guidance.` });
        return false;
      }
      const text = prompt.trim();
      if (!text) return false;
      const response = taskLoopReviewResponse(run, "fix_selected", choices, text);
      if (!response) {
        toastManager.add({
          id: plan.guidanceToastId,
          type: "info",
          title:
            text.length > 2048
              ? gt`Shorten your guidance to 2,048 characters.`
              : !run.latestSnapshot
                ? m(taskLoopReason.snapshot_incomplete)
                : gt`Choose option A or B above first.`,
        });
        return false;
      }
      const pending = act(response);
      if (!pending) return false;
      void pending.then((sent) => {
        const drafts = useComposerDraftStore.getState();
        if (sent && drafts.getComposerDraft(threadRef)?.prompt === prompt)
          drafts.setPrompt(threadRef, "");
      });
      return true;
    },
  };
}

export function useTaskLoopComposer(input: {
  entry: TaskLoopEntry | null;
  thread: Thread | undefined;
  threadRef: ScopedThreadRef;
  draftId: DraftId | null;
  prompt: string;
  modelSelection: ModelSelection;
  runtimeMode: RuntimeMode;
  disabled: boolean;
}) {
  const { entry, threadRef, thread, draftId, prompt, modelSelection, runtimeMode } = input;
  const { environmentId, threadId } = threadRef;
  const m = useMessages();
  const gt = useGT();
  const promote = useOrchestrationCommand(serverEnvironment.createTaskLoopSource, {
    reportFailure: false,
  });
  const challenge = useTaskLoopChallenge(threadRef);
  const launch = useAtomCommand(serverEnvironment.launchTaskLoop, { reportFailure: false });
  const [pending, setPending] = useState<ScopedThreadRef | null>(null);
  const plan = use(TaskLoopPlanContext);
  if (
    !entry ||
    !thread ||
    use(TaskLoopRefreshingContext) ||
    (plan && !["completed", "failed", "cancelled"].includes(plan.run.phase))
  )
    return null;
  const { recipe, turns, reviewOrigin } = entry;
  const hasHistory = turns > 0;
  const text = prompt.trim();
  const blocked =
    input.disabled ||
    Boolean(plan?.busy) ||
    (pending?.environmentId === environmentId && pending.threadId === threadId);
  const start = async (entryPoint: TaskLoopAction) => {
    if (blocked || (entryPoint === "review_changes" && !reviewOrigin)) return;
    const action = taskLoopStartAction(text, hasHistory, entryPoint);
    if (!action) return;
    if (action === "too-long") {
      toastManager.add({ type: "error", title: gt`Shorten the requirement to 24,000 characters.` });
      return;
    }
    setPending(threadRef);
    const store = useComposerDraftStore.getState();
    const draft = draftId ? store.getDraftSession(draftId) : null;
    if (draft && draftId && !draft.promotedTo) {
      markPromotedDraftThreadByRef(threadRef);
      const group = draftSendGroup(draft.group, environmentId);
      const created = await promote({
        environmentId,
        input: {
          commandId: CommandId.make(randomUUID()),
          creationSource: "web",
          threadId,
          projectId: thread.projectId,
          title:
            action === "challenge"
              ? gt`Requirements review`
              : action === "review_changes"
                ? gt`Review current changes`
                : text.slice(0, 120).trim(),
          modelSelection,
          runtimeMode,
          interactionMode: draft.interactionMode,
          workspaceStrategy: {
            ...(thread.worktreePath
              ? { type: "existing_worktree" as const, worktreePath: thread.worktreePath }
              : { type: "root" as const }),
            ...(thread.branch ? { branch: thread.branch } : {}),
          },
          ...(group ? { group } : {}),
        },
      });
      if (created._tag === "Failure") {
        restoreFailedDraftThread(draftId, draft, threadId);
        toastManager.add({ type: "error", title: taskLoopFailure(created.cause, m) });
        setPending(null);
        return;
      }
      finalizePromotedDraftThreadByRef(threadRef);
    }
    const request = { sourceThreadId: threadId, requestId: randomUUID(), config: recipe.config };
    const result =
      action === "challenge"
        ? await challenge({
            environmentId,
            input: { ...request, ...(text ? { draftText: text } : {}) },
          })
        : await launch({
            environmentId,
            input:
              action === "review_changes"
                ? { ...request, mode: action, ...(text ? { note: text } : {}) }
                : { ...request, requirement: text },
          });
    setPending(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: taskLoopFailure(result.cause, m) });
      return;
    }
    const live = useComposerDraftStore.getState();
    if (text && live.getComposerDraft(threadRef)?.prompt === prompt) live.setPrompt(threadRef, "");
  };
  return {
    challenge: () => void start("challenge"),
    control: (
      <TaskLoopMenu
        recipe={recipe}
        disabled={blocked}
        canPlan={hasHistory || !!text}
        hasText={!!text}
        reviewOrigin={reviewOrigin}
        onStart={(action) => void start(action)}
      />
    ),
  };
}
