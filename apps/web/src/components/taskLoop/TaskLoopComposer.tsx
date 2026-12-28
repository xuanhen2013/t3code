import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { useGT, useMessages } from "gt-react";
import { RocketIcon, ScanSearchIcon } from "lucide-react";
import { use, useState } from "react";
import {
  type DraftId,
  finalizePromotedDraftThreadByRef,
  markPromotedDraftThreadByRef,
  restoreFailedDraftThread,
  useComposerDraftStore,
} from "~/composerDraftStore";
import { draftSendGroup } from "~/lib/draftThreadGroup";
import { cn, randomUUID } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { useOrchestrationCommand } from "~/state/use-orchestration-command";
import type { Thread } from "~/types";
import { ComposerControl } from "../chat/ComposerControl";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { RecipePopover, presetName, type Recipe } from "./TaskLoopRecipe";
import { TaskLoopRefreshingContext } from "./TaskLoopPlanState";
import { taskLoopStartAction } from "./taskLoop.logic";
import { modeLabel, targetLabel, taskLoopFailure } from "./taskLoopCopy";

export interface TaskLoopEntry {
  recipe: Recipe;
  hasHistory: boolean;
  turns: number;
  active: boolean;
}

export function useTaskLoopComposer(input: {
  collapsed: boolean;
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
  const challenge = useAtomCommand(serverEnvironment.challengeTaskLoop, { reportFailure: false });
  const launch = useAtomCommand(serverEnvironment.launchTaskLoop, { reportFailure: false });
  const [pending, setPending] = useState<ScopedThreadRef | null>(null);
  if (!entry || !thread) return null;
  const { recipe, hasHistory, turns } = entry;
  const text = prompt.trim();
  const blocked =
    use(TaskLoopRefreshingContext) ||
    entry.active ||
    input.disabled ||
    (pending?.environmentId === environmentId && pending.threadId === threadId);
  const disabled = blocked || (!text && !hasHistory);
  const start = async (review: boolean) => {
    if (disabled) return;
    const action = taskLoopStartAction(text, hasHistory, review);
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
          title: action === "challenge" ? gt`Requirements review` : text.slice(0, 120).trim(),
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
        : await launch({ environmentId, input: { ...request, requirement: text } });
    setPending(null);
    if (result._tag === "Failure") {
      toastManager.add({ type: "error", title: taskLoopFailure(result.cause, m) });
      return;
    }
    const live = useComposerDraftStore.getState();
    if (text && live.getComposerDraft(threadRef)?.prompt === prompt) live.setPrompt(threadRef, "");
  };
  const label = hasHistory && !input.collapsed ? gt`Review and draft a plan` : gt`Review first`;
  const launchLabel = gt`Launch directly`;
  const developer = presetName(recipe, "developerPresetId", modelSelection.model);
  const reviewer = presetName(recipe, "reviewerPresetId", gt`Reviewer`);
  const summary = [
    `${developer} → ${reviewer}`,
    m(modeLabel[recipe.config.reviewMode]),
    recipe.config.useWorktree ? gt`Separate branch` : null,
    m(targetLabel[recipe.config.deliveryTarget]),
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    challenge: () => void start(true),
    left: (
      <SharedTooltipTrigger
        label={`${label} · Alt+Shift+K`}
        render={
          <ComposerControl
            type="button"
            size="xs"
            data-composer-context-control
            data-testid="task-loop-challenge"
            disabled={disabled}
            aria-label={label}
            aria-keyshortcuts="Alt+Shift+K"
            className="me-1 h-7 rounded-full bg-task-loop/10 font-medium text-task-loop-foreground hover:bg-task-loop/20 disabled:bg-transparent disabled:text-muted-foreground"
            onClick={() => void start(true)}
          />
        }
      >
        <ScanSearchIcon className="size-3.5" />
        <span
          className={cn(
            "hidden max-w-12 truncate text-xs @[420px]/actions:inline @[420px]/actions:max-w-24 @[510px]/actions:max-w-36",
            input.collapsed && "@[340px]/actions:inline",
          )}
        >
          {label}
        </span>
        {turns >= 8 && (
          <span className="hidden font-normal opacity-80 @[650px]/actions:inline">
            · {gt`${{ turns }} turns`}
          </span>
        )}
      </SharedTooltipTrigger>
    ),
    right: (
      <div
        data-composer-context-control
        className="flex shrink-0 items-center overflow-hidden rounded-full bg-task-loop text-white shadow-xs"
      >
        <SharedTooltipTrigger
          label={summary}
          render={
            <button
              type="button"
              disabled={disabled}
              aria-label={launchLabel}
              data-testid="task-loop-launch"
              className="flex h-7 items-center justify-center gap-1 px-2.5 text-xs font-medium hover:bg-white/15 focus-visible:ring-2 focus-visible:ring-inset disabled:opacity-60"
              onClick={() => void start(false)}
            />
          }
        >
          <RocketIcon className="size-3.5" />
          <span className="hidden max-w-14 truncate @[340px]/actions:inline @[420px]/actions:max-w-16 @[510px]/actions:max-w-28">
            {launchLabel}
          </span>
        </SharedTooltipTrigger>
        <RecipePopover recipe={recipe} disabled={blocked} />
      </div>
    ),
  };
}
