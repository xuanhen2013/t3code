import { CommandId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { part, plural, useGT, useMessages } from "gt-react";
import { ScanSearchIcon } from "lucide-react";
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
import { ComposerControl } from "../chat/ComposerControl";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { toastManager } from "../ui/toast";
import { RecipePopover, type Recipe } from "./TaskLoopRecipe";
import { TaskLoopRefreshingContext } from "./TaskLoopPlanState";
import { taskLoopStartAction } from "./taskLoop.logic";
import { taskLoopFailure } from "./taskLoopCopy";

export interface TaskLoopEntry {
  recipe: Recipe;
  turns: number;
  active: boolean;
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
  const challenge = useAtomCommand(serverEnvironment.challengeTaskLoop, { reportFailure: false });
  const launch = useAtomCommand(serverEnvironment.launchTaskLoop, { reportFailure: false });
  const [pending, setPending] = useState<ScopedThreadRef | null>(null);
  if (!entry || !thread) return null;
  const { recipe, turns } = entry;
  const hasHistory = turns > 0;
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
  const label = hasHistory ? gt`Draft plan` : gt`Review first`;
  const hint = hasHistory
    ? gt`Review the conversation and draft a plan.`
    : gt`Check your requirement for blind spots before starting.`;
  const count = hasHistory
    ? gt`${plural({ turns }, { one: part`${{ turns }} turn`, other: part`${{ turns }} turns` })}`
    : null;
  return {
    challenge: () => void start(true),
    control: (
      <div
        data-composer-context-control
        data-testid="task-loop-control"
        className="me-1 flex shrink-0 items-center overflow-hidden rounded-lg border border-border/75 bg-muted/25"
      >
        <SharedTooltipTrigger
          label={[hint, count, "Alt+Shift+K"].filter(Boolean).join(" · ")}
          render={<span className="flex" />}
        >
          <ComposerControl
            size="xs"
            data-testid="task-loop-challenge"
            disabled={disabled}
            aria-label={label}
            aria-keyshortcuts="Alt+Shift+K"
            className="rounded-e-none"
            onClick={() => void start(true)}
          >
            <ScanSearchIcon className="hidden size-3.5 @[420px]/actions:block" />
            <span className="max-w-20 truncate text-xs @[420px]/actions:max-w-36">{label}</span>
          </ComposerControl>
        </SharedTooltipTrigger>
        <RecipePopover
          recipe={recipe}
          disabled={blocked}
          direct={{ hasText: !!text, launch: () => void start(false) }}
        />
      </div>
    ),
  };
}
