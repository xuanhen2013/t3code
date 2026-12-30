import { useAtom } from "@effect/atom-react";
import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  answerTaskQuestion,
  editTaskCard,
  taskCardSubmission,
  taskPlanMarkdown,
  type TaskLoopChoice,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  TASK_CARD_DETAILS_MAX_LENGTH,
  TaskCardContent,
  type TaskLoopConfigPatch,
  type TaskLoopResolveDecisionInput,
  type TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import * as Schema from "effect/Schema";
import * as Atom from "effect/reactivity/Atom";
import { useGT, useMessages } from "gt-react";
import { createContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { DiffInspection } from "~/diffPanelStore";
import { randomUUID } from "~/lib/utils";
import {
  buildProposedPlanMarkdownFilename,
  downloadPlanAsTextFile,
  normalizePlanMarkdownForExport,
} from "~/proposedPlan";
import { useRightPanelStore } from "~/rightPanelStore";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";
import type { Recipe } from "./TaskLoopRecipe";
import { cardLabel, taskLoopFailure, taskLoopReason } from "./taskLoopCopy";

const validCard = Schema.is(TaskCardContent);
type Draft = ReturnType<typeof editTaskCard>;
type Decision<T = TaskLoopResolveDecisionInput> = T extends TaskLoopResolveDecisionInput
  ? Omit<T, "runId" | "expectedRevision">
  : never;
type Action = "save" | "launch" | "refresh" | "cancel" | "resume" | "pause" | "retry" | Decision;
interface PlanState {
  run: TaskLoopRun;
  replaces?: string;
  draft: Draft | null;
  changes: TaskLoopConfigPatch;
  choices: ReadonlyMap<string, TaskLoopChoice>;
  editing: boolean;
  attempted: boolean;
}

function initialState(run: TaskLoopRun): PlanState {
  return {
    run,
    draft: run.card ? editTaskCard(run.card, run.questions) : null,
    changes: {},
    choices: new Map(),
    editing: false,
    attempted: false,
  };
}

interface PlanProps {
  run: TaskLoopRun | null;
  threadRef: ScopedThreadRef;
  recipe: Recipe;
  cwd: string | undefined;
  onQuote: (text: string) => boolean;
  onOpenExecutionThread: (threadId: ThreadId) => void;
  onInspectDiff: (target: DiffInspection) => void;
  onDiff: (() => void) | undefined;
  planLayout: "sheet" | "open" | "closed";
  hasPlanTab: boolean;
}

// The server deliberately omits private drafts from the run feed. Keep only this chat's
// latest draft in memory so retrying a terminal challenge can send the same requirement.
const challengeDraft = Atom.family((_key: string) =>
  Atom.make<{ runId: string; text: string } | null>(null),
);

function challengeDraftText(markdown: string) {
  return markdown
    .slice(0, TASK_CARD_DETAILS_MAX_LENGTH)
    .replace(/\p{Surrogate}$/u, "")
    .trim();
}

export function useTaskLoopChallenge(threadRef: ScopedThreadRef) {
  const challenge = useAtomCommand(serverEnvironment.challengeTaskLoop, { reportFailure: false });
  const [draft, setDraft] = useAtom(challengeDraft(scopedThreadKey(threadRef)));
  return async (request: Parameters<typeof challenge>[0], retryId?: string) => {
    const text = request.input.draftText || (draft?.runId === retryId ? draft?.text : undefined);
    const result = await challenge(
      text ? { ...request, input: { ...request.input, draftText: text } } : request,
    );
    if (result._tag === "Success") setDraft(text ? { runId: result.value.id, text } : null);
    return result;
  };
}

function usePlanState(props: PlanProps) {
  const { run: snapshot, threadRef, recipe, cwd, onQuote } = props;
  const gt = useGT();
  const m = useMessages();
  const update = useAtomCommand(serverEnvironment.updateTaskLoopCard, { reportFailure: false });
  const launch = useAtomCommand(serverEnvironment.launchTaskLoop, { reportFailure: false });
  const cancel = useAtomCommand(serverEnvironment.cancelTaskLoop, { reportFailure: false });
  const challenge = useTaskLoopChallenge(threadRef);
  const pause = useAtomCommand(serverEnvironment.pauseTaskLoop, { reportFailure: false });
  const resume = useAtomCommand(serverEnvironment.resumeTaskLoop, { reportFailure: false });
  const resolve = useAtomCommand(serverEnvironment.resolveTaskLoopDecision, {
    reportFailure: false,
  });
  const [local, setLocal] = useState<PlanState | null>(null);
  const [pending, setPending] = useState<Action | null>(null);
  const inFlight = useRef(false);

  if (!snapshot) return { pending, plan: null };
  // RPCs can arrive before their feed events. Keep the latest revision and bridge the cancelled
  // snapshot between a successful refresh and the new run appearing in the feed.
  const replacing = local?.replaces === snapshot.id;
  const state =
    local &&
    (replacing || (local.run.id === snapshot.id && local.run.revision >= snapshot.revision))
      ? local
      : initialState(snapshot);
  const { run, draft, changes, editing, attempted } = state;
  if (run.phase === "cancelled") return { pending, plan: null };
  const editable =
    !run.reviewOrigin &&
    !run.executionThreadId &&
    (run.phase === "awaiting_card" || run.phase === "paused");
  const submission = editable && draft ? taskCardSubmission(draft) : null;
  const invalid = !submission
    ? null
    : !submission.card.acceptance.length || !submission.card.title || !submission.card.goal
      ? gt`Add a title, task details and at least one acceptance criterion.`
      : !validCard(submission.card)
        ? gt`Use up to 32 entries per list and 640 characters per entry.`
        : null;
  const card = run.reviewOrigin ? null : (submission?.card ?? run.card);
  const document =
    card &&
    taskPlanMarkdown(card, {
      scope: m(cardLabel.scope),
      nonGoals: m(cardLabel.nonGoals),
      codeAnchors: m(cardLabel.codeAnchors),
      acceptance: m(cardLabel.acceptance),
    });
  const download = () => {
    if (document)
      downloadPlanAsTextFile(
        buildProposedPlanMarkdownFilename(document.markdown),
        normalizePlanMarkdownForExport(document.markdown),
      );
  };
  const target =
    draft?.fields.deliveryTarget ?? changes.deliveryTarget ?? run.config.deliveryTarget;
  const config = {
    ...run.config,
    ...changes,
    deliveryTarget: recipe.targets.includes(target) ? target : recipe.config.deliveryTarget,
  };
  if (editable) {
    for (const key of recipe.locked) Object.assign(config, { [key]: recipe.config[key] });
    if (!recipe.isGit) config.useWorktree = false;
  }
  const change = (patch: TaskLoopConfigPatch) => {
    const { deliveryTarget } = patch;
    setLocal({
      ...state,
      changes: { ...changes, ...patch },
      draft:
        draft && deliveryTarget
          ? {
              ...draft,
              fields: { ...draft.fields, deliveryTarget },
              base: { ...draft.base, deliveryTarget },
            }
          : draft,
    });
  };
  const edit = (key: "title" | "goal" | "nonGoals" | "acceptance", value: string) => {
    if (!draft) return;
    setLocal({
      ...state,
      draft: {
        ...draft,
        fields: { ...draft.fields, [key]: value },
        base: { ...draft.base, [key]: value },
      },
    });
  };
  const answer = (id: string, value: Parameters<typeof answerTaskQuestion>[2]) => {
    if (draft) setLocal({ ...state, draft: answerTaskQuestion(draft, id, value) });
  };
  const { environmentId } = threadRef;
  const input = { runId: run.id, expectedRevision: run.revision };
  const guidanceToastId = `task-loop-guidance:${environmentId}:${run.id}`;
  const perform = async (action: Action) => {
    if (typeof action !== "string")
      return resolve({ environmentId, input: { ...action, ...input } });
    if (action === "resume" && editable && !run.card && Object.keys(changes).length) {
      const saved = await update({ environmentId, input: { ...input, config } });
      if (saved._tag === "Failure") return saved;
      setLocal(initialState(saved.value));
      return resume({ environmentId, input: { ...input, expectedRevision: saved.value.revision } });
    }
    if (action === "save" || action === "launch") {
      if (!submission || !editable) return;
      if (invalid || (action === "launch" && submission.unanswered)) {
        setLocal({ ...state, attempted: true });
        return;
      }
      const saved = await update({
        environmentId,
        input: {
          ...input,
          card: { ...submission.card, deliveryTarget: config.deliveryTarget },
          answers: submission.answers,
          config,
        },
      });
      if (saved._tag === "Failure") return saved;
      setLocal({ ...state, run: saved.value, editing: false, attempted: false, changes: {} });
      if (action === "launch") {
        return launch({
          environmentId,
          input: { ...input, expectedRevision: saved.value.revision },
        });
      }
      return saved;
    }
    if (action === "refresh") {
      if (!editable || !document) return;
      const answers = draft?.questions.flatMap((question) => {
        const choice = question.options.find((option) => option.id === question.selectedOptionId);
        const answer = [choice?.label, question.customNote?.trim()].filter(Boolean).join("\n");
        return answer ? [question.question, answer] : [];
      });
      const draftText = challengeDraftText(
        [gt`Update from latest chat`, ...(answers ?? []), document.markdown].join("\n\n"),
      );
      // Release the source's unique active slot before re-reading its latest messages.
      const cancelled = await cancel({ environmentId, input });
      if (cancelled._tag === "Failure") return cancelled;
      return challenge({
        environmentId,
        input: {
          requestId: randomUUID(),
          sourceThreadId: run.sourceThreadId,
          config,
          draftText,
        },
      });
    }
    if (action === "retry") {
      if (run.reviewOrigin) {
        return launch({
          environmentId,
          input: {
            mode: "review_changes",
            sourceThreadId: run.sourceThreadId,
            requestId: randomUUID(),
            config: recipe.config,
            ...(run.card ? { note: run.card.goal, title: run.card.title } : {}),
          },
        });
      }
      // Failed challenges are terminal. Start a new one at the same conversation boundary.
      return challenge(
        {
          environmentId,
          input: {
            requestId: randomUUID(),
            sourceThreadId: run.sourceThreadId,
            config: recipe.config,
            ...(document ? { draftText: challengeDraftText(document.markdown) } : {}),
            ...(run.throughMessageId ? { throughMessageId: run.throughMessageId } : {}),
          },
        },
        run.id,
      );
    }
    return { pause, resume, cancel }[action]({ environmentId, input });
  };
  const applyAction = async (action: Action) => {
    const result = await perform(action);
    if (result?._tag === "Failure") {
      toastManager.add({
        type: "error",
        title: taskLoopFailure(result.cause, m),
        ...(action === "refresh"
          ? { actionProps: { children: gt`Save as .md`, onClick: download } }
          : {}),
      });
    } else if (result && action !== "save") {
      setLocal({
        ...initialState(result.value),
        ...(action === "refresh" || action === "retry" ? { replaces: run.id } : {}),
      });
    }
    return result?._tag === "Success";
  };
  const act = (action: Action) => {
    if (inFlight.current) return;
    if (typeof action !== "string") toastManager.close(guidanceToastId);
    inFlight.current = true;
    setPending(action);
    // Publish the replacement before clearing "refresh", even when the feed still says cancelled.
    return applyAction(action).finally(() => {
      inFlight.current = false;
      setPending(null);
    });
  };
  return {
    pending: replacing ? "refresh" : pending,
    plan: {
      run,
      threadRef,
      cwd,
      onQuote,
      onOpenExecutionThread: props.onOpenExecutionThread,
      onInspectDiff: props.onInspectDiff,
      onDiff: props.onDiff,
      choices: state.choices,
      guidanceToastId,
      choose: (id: string, choice: TaskLoopChoice) => {
        toastManager.close(guidanceToastId);
        setLocal({ ...state, choices: new Map(state.choices).set(id, choice) });
      },
      draft,
      document,
      download,
      editable,
      editing,
      edit,
      setSubtasks: (subtasks: NonNullable<TaskCardContent["subtasks"]>) => {
        if (draft && editable)
          setLocal({
            ...state,
            draft: {
              ...draft,
              fields: { ...draft.fields, subtasks },
              base: { ...draft.base, subtasks },
            },
          });
      },
      answer,
      act,
      recipe: { ...recipe, config, change },
      busy: replacing || pending !== null,
      layout: props.planLayout,
      startEditing: () => setLocal({ ...state, editing: true }),
      openPlan: () => useRightPanelStore.getState().open(threadRef, "task-plan"),
      error:
        (editing || attempted ? invalid : null) ??
        (attempted && submission?.unanswered ? m(taskLoopReason.unanswered) : null),
    },
  };
}

export type TaskPlan = NonNullable<ReturnType<typeof usePlanState>["plan"]>;
export const TaskLoopPlanContext = createContext<TaskPlan | null>(null);
export const TaskLoopRefreshingContext = createContext(false);

export function TaskLoopPlanProvider({ children, ...props }: PlanProps & { children: ReactNode }) {
  const { plan, pending } = usePlanState(props);
  const { hasPlanTab, threadRef } = props;
  const refreshing = pending === "refresh" || pending === "retry";
  const hasDocument = !!plan?.document || plan?.run.phase === "challenging" || refreshing;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- A cancelled draft can disappear on another client while its tab is in the background.
  useEffect(() => {
    if (hasPlanTab && !hasDocument)
      useRightPanelStore.getState().closeSurface(threadRef, "task-plan");
  }, [hasPlanTab, hasDocument, threadRef]);
  return (
    <TaskLoopRefreshingContext value={refreshing}>
      <TaskLoopPlanContext value={plan}>{children}</TaskLoopPlanContext>
    </TaskLoopRefreshingContext>
  );
}
