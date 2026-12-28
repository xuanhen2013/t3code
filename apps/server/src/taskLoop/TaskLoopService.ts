import { CommandId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TASK_CARD_DETAILS_MAX_LENGTH,
  TaskLoopError,
  type TaskLoopChallengeInput,
  type TaskLoopChallengeOutput,
  type TaskLoopConfigPatch,
  type TaskLoopLaunchInput,
  type TaskLoopMutationInput,
  type TaskLoopSetReviewModeInput,
  type TaskLoopUpdateCardInput,
  type TaskLoopRun,
  type TaskCardContent,
  type TaskCardPatch,
  type ChallengeQuestion,
} from "@t3tools/contracts/taskLoop";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Result from "effect/Result";
import * as Semaphore from "effect/Semaphore";
import * as TaskLoopAgents from "./TaskLoopAgents.ts";
import { boundedText } from "./TaskLoopEvidence.ts";
import * as TaskLoopStore from "./TaskLoopStore.ts";
import { digest, sealCard, transition } from "./TaskLoopState.ts";

type Mutation = typeof TaskLoopMutationInput.Type;
type Launch = typeof TaskLoopLaunchInput.Type;
type Challenge = typeof TaskLoopChallengeInput.Type;
type Command<A> = (input: A) => Effect.Effect<TaskLoopRun, TaskLoopError>;

export class TaskLoopService extends Context.Service<
  TaskLoopService,
  Pick<TaskLoopStore.TaskLoopStore["Service"], "getByThread" | "list" | "subscribe"> & {
    readonly challenge: Command<Challenge>;
    readonly updateCard: Command<typeof TaskLoopUpdateCardInput.Type>;
    readonly launch: Command<Launch>;
    readonly setReviewMode: Command<typeof TaskLoopSetReviewModeInput.Type>;
    readonly pause: Command<Mutation>;
    readonly resume: Command<Mutation>;
    readonly cancel: Command<Mutation>;
  }
>()("t3/taskLoop/TaskLoopService") {}

const make = Effect.gen(function* () {
  const agents = yield* TaskLoopAgents.TaskLoopAgents;
  const store = yield* TaskLoopStore.TaskLoopStore;
  const random = yield* SecureRandom.SecureRandom;
  const jobs = yield* FiberMap.make<string>();
  // Serialize only the dispatch/stop boundary. No model response is awaited under this lock.
  const dispatchLock = yield* Semaphore.make(1);
  type Source = Effect.Success<ReturnType<typeof agents.source>>;

  const checkDefaults = Effect.fn("TaskLoopService.checkDefaults")(function* (
    { settings }: Source,
    config: TaskLoopConfigPatch,
  ) {
    for (const key of agents.lockedDefaults) {
      if (config[key] !== undefined && config[key] !== settings.taskLoopDefaults[key])
        return yield* new TaskLoopError({ code: "permission_denied" });
    }
  });

  const current = Effect.fn("TaskLoopService.current")(function* ({
    runId,
    expectedRevision,
  }: Mutation) {
    const run = yield* store.get(runId);
    if (!run) return yield* new TaskLoopError({ code: "not_found" });
    if (run.revision !== expectedRevision)
      return yield* new TaskLoopError({ code: "revision_conflict" });
    return run;
  });
  const begin = Effect.fn("TaskLoopService.begin")(function* (
    input: Challenge | Exclude<Launch, Mutation>,
  ) {
    const id = digest(input.sourceThreadId.length + ":" + input.sourceThreadId + input.requestId);
    if (yield* store.get(id)) return yield* new TaskLoopError({ code: "revision_conflict" });
    const context = yield* agents.source(input.sourceThreadId);
    const { thread, settings, cwd } = context;
    const recipe = (yield* store.recipe(thread.projectId))?.config;
    const defaults = settings.taskLoopDefaults;
    const rememberedPreset = (key: "developerPresetId" | "reviewerPresetId") => {
      const id = recipe?.[key];
      return id === null ||
        (id !== undefined && settings.modelPresets.some((preset) => preset.id === id))
        ? id
        : defaults[key];
    };
    if ("requirement" in input && input.config) yield* checkDefaults(context, input.config);
    const requested =
      input.config?.useWorktree ?? recipe?.useWorktree ?? thread.worktreePath !== null;
    const useWorktree = requested && (yield* agents.canUseWorktree(context.root));
    if (input.config?.useWorktree && !useWorktree)
      return yield* new TaskLoopError({ code: "workspace_unavailable" });
    const config = {
      developerPresetId: rememberedPreset("developerPresetId"),
      reviewerPresetId: rememberedPreset("reviewerPresetId"),
      reviewMode: recipe?.reviewMode ?? defaults.reviewMode,
      deliveryTarget:
        input.config?.deliveryTarget ?? recipe?.deliveryTarget ?? (yield* agents.delivery(cwd)),
      ...input.config,
      useWorktree,
    };
    for (const key of agents.lockedDefaults) Object.assign(config, { [key]: defaults[key] });
    const now = DateTime.formatIso(yield* DateTime.now);
    const card =
      "requirement" in input
        ? sealCard({
            title: input.title ?? input.requirement.slice(0, 120).trim(),
            goal: input.requirement,
            scope: [],
            nonGoals: [],
            codeAnchors: [],
            acceptance: ["Verify the stated requirement and report the checks performed."],
            deliveryTarget: config.deliveryTarget,
          })
        : null;
    const run: TaskLoopRun = {
      id,
      revision: 0,
      projectId: thread.projectId,
      sourceThreadId: thread.id,
      executionThreadId: null,
      throughMessageId: "throughMessageId" in input ? input.throughMessageId : null,
      commandId: null,
      messageId: null,
      config,
      developerSelection: null,
      reviewerSelection: null,
      runtimeMode: context.runtimeMode,
      card,
      questions: [],
      createdAt: now,
      updatedAt: now,
      phase: "challenging",
      statusReason: { code: "challenge_started" },
      badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 2 },
    };
    return { run, context };
  });

  const suspend = Effect.fn("TaskLoopService.suspend")(function* (
    run: TaskLoopRun,
    error: TaskLoopError,
  ) {
    return yield* store.save(yield* transition(run, "paused", error.code), run.revision);
  });

  const finishChallenge = Effect.fn("TaskLoopService.finishChallenge")(function* (
    started: TaskLoopRun,
    result: Result.Result<TaskLoopChallengeOutput, TaskLoopError>,
  ) {
    const latest = yield* store.get(started.id);
    if (latest?.phase !== "challenging" || latest.throughMessageId !== started.throughMessageId)
      return;
    if (Result.isFailure(result)) {
      yield* store.save(yield* transition(latest, "failed", result.failure.code), latest.revision);
      return;
    }
    const baseCard = { ...result.success.card, deliveryTarget: latest.config.deliveryTarget };
    const questions = result.success.questions.map((question) => ({
      ...question,
      selectedOptionId: null,
      customNote: null,
    }));
    const ready = yield* transition(
      { ...latest, card: sealCard(baseCard), questions },
      "awaiting_card",
      "card_ready",
    );
    yield* store.save(ready, latest.revision, { baseCard });
  }, dispatchLock.withPermits(1));

  const challenge = Effect.fn("TaskLoopService.challenge")(function* (
    run: TaskLoopRun,
    context: Source,
    draftText?: string,
  ) {
    if (run.revision > 0) {
      yield* checkDefaults(context, run.config);
      if (run.config.useWorktree && !(yield* agents.canUseWorktree(context.root)))
        return yield* new TaskLoopError({ code: "workspace_unavailable" });
    }
    // Keep only a scrubbed draft for pause/resume, out of the run feed and chat transcript.
    const draft = draftText ? boundedText(draftText, 3 * TASK_CARD_DETAILS_MAX_LENGTH) : undefined;
    const conversation = yield* agents.conversation(
      context,
      run.throughMessageId,
      draft ?? (run.revision > 0 ? yield* store.challengeDraft(run.id) : undefined),
      run.revision > 0,
    );
    const options = draft ? { challengeDraft: draft } : {};
    const resolved = yield* Effect.result(agents.resolve(context, run.config, true));
    if (Result.isFailure(resolved))
      return yield* store.save(
        yield* transition(
          { ...run, throughMessageId: conversation.throughMessageId },
          "paused",
          resolved.failure.code,
        ),
        run.revision,
        options,
      );
    return yield* Effect.gen(function* () {
      const started = yield* store.save(
        yield* transition(
          {
            ...run,
            ...resolved.success,
            throughMessageId: conversation.throughMessageId,
          },
          "challenging",
          "challenge_started",
        ),
        run.revision,
        { workspace: context.cwd, ...options },
      );
      const job = Effect.gen(function* () {
        const result = yield* agents.runChallenge(context, started, conversation.text).pipe(
          Effect.catchDefect(() => Effect.fail(new TaskLoopError({ code: "challenge_failed" }))),
          Effect.result,
        );
        yield* finishChallenge(started, result);
      }).pipe(
        Effect.interruptible,
        Effect.catch((error) =>
          Effect.logWarning("Task loop challenge state update failed", { code: error.code }),
        ),
      );
      // The durable challenge and its cancellable worker must survive an RPC disconnect together.
      yield* FiberMap.run(jobs, started.id, job);
      return started;
    }).pipe(dispatchLock.withPermits(1), Effect.uninterruptible);
  });

  const updateCard = Effect.fn("TaskLoopService.updateCard")(function* (
    input: typeof TaskLoopUpdateCardInput.Type,
  ) {
    const run = yield* current(input);
    if ((run.phase !== "awaiting_card" && run.phase !== "paused") || run.executionThreadId)
      return yield* new TaskLoopError({ code: "invalid_phase" });
    if (input.config && (agents.lockedDefaults.size > 0 || input.config.useWorktree)) {
      const context = yield* agents.source(run.sourceThreadId, run.projectId);
      yield* checkDefaults(context, input.config);
      if (input.config.useWorktree && !(yield* agents.canUseWorktree(context.root)))
        return yield* new TaskLoopError({ code: "workspace_unavailable" });
    }
    if (!run.card) {
      if (input.card || input.answers || !input.config)
        return yield* new TaskLoopError({ code: "invalid_phase" });
      return yield* store.save(
        yield* transition(
          { ...run, config: { ...run.config, ...input.config } },
          run.phase,
          run.statusReason.code,
        ),
        run.revision,
      );
    }
    const questions: ChallengeQuestion[] = [...run.questions];
    const changedFields = new Set<string>();
    const patchFor = (q: ChallengeQuestion) =>
      q.options.find((o) => o.id === q.selectedOptionId)?.cardPatch;
    for (const answer of input.answers ?? []) {
      const index = questions.findIndex((q) => q.id === answer.id);
      const question = questions[index];
      if (
        !question ||
        (answer.selectedOptionId !== null &&
          !question.options.some((o) => o.id === answer.selectedOptionId))
      ) {
        return yield* new TaskLoopError({ code: "invalid_answer" });
      }
      const answered = { ...question, ...answer };
      if (question.selectedOptionId !== answer.selectedOptionId) {
        for (const q of [question, answered]) {
          for (const field of Object.keys(patchFor(q) ?? {})) changedFields.add(field);
        }
      }
      questions[index] = answered;
    }
    // Rebuild from the user's edits, so switching away from an option also removes its patch.
    const base: TaskCardContent = (yield* store.baseCard(run.id)) ?? run.card;
    const edits: TaskCardPatch = {
      ...input.card,
      ...(input.config?.deliveryTarget ? { deliveryTarget: input.config.deliveryTarget } : {}),
    };
    const baseCard = { ...base, ...edits };
    // A note or an unrelated answer must not overwrite a manual edit on a patched field.
    const draft = { ...baseCard };
    for (const q of questions) Object.assign(draft, patchFor(q));
    const patch = Object.fromEntries(
      Object.entries(draft).filter(([key]) => changedFields.has(key)),
    );
    const card = sealCard({ ...run.card, ...patch, ...edits }, run.card);
    const config = { ...run.config, ...input.config, deliveryTarget: card.deliveryTarget };
    const ready = yield* transition(
      { ...run, card, config, questions },
      "awaiting_card",
      "card_ready",
    );
    return yield* store.save(ready, run.revision, { baseCard });
  });

  const execute = Effect.fn("TaskLoopService.execute")(function* (
    run: TaskLoopRun,
    context: Source,
    action: "launch" | "continue" | "retry" = "launch",
  ) {
    yield* checkDefaults(context, run.config);
    if (!run.card || run.questions.some((q) => !q.selectedOptionId && !q.customNote))
      return yield* new TaskLoopError({ code: "unanswered" });
    const continuation =
      action === "continue" ||
      (action === "retry" && run.commandId?.startsWith("task-loop:resume:") === true);
    const workspace = yield* store.workspace(run.id);
    const { useWorktree } = run.config;
    const needsCheckout =
      useWorktree &&
      !continuation &&
      (run.executionThreadId ? !workspace : !context.thread.worktreePath);
    if (needsCheckout && run.revision > 0 && !(yield* agents.canUseWorktree(context.root)))
      return yield* new TaskLoopError({ code: "workspace_unavailable" });
    const cwd = !useWorktree
      ? context.root
      : run.worktreePath
        ? yield* agents.checkedWorktree(run.projectId, context.root, run.worktreePath)
        : context.cwd;
    if (workspace && workspace !== (run.executionThreadId ? cwd : context.cwd))
      return yield* new TaskLoopError({ code: "workspace_changed" });
    const target = { ...context, cwd };
    const resolved = yield* Effect.result(
      agents.resolve(target, run.config, false, run.executionThreadId ? run : undefined),
    );
    if (Result.isFailure(resolved)) return yield* suspend(run, resolved.failure);
    const executionThreadId =
      run.executionThreadId ?? ThreadId.make("task-loop:" + (yield* random.uuidV4()));
    const token = yield* random.uuidV4();
    const commandId =
      action === "retry" && run.commandId
        ? run.commandId
        : CommandId.make((continuation ? "task-loop:resume:" : "task-loop:dispatch:") + token);
    const messageId =
      action === "retry" && run.messageId
        ? run.messageId
        : MessageId.make("task-loop:message:" + token);
    const draft = { ...run, ...resolved.success, executionThreadId, commandId, messageId };
    if (!needsCheckout) {
      const baseline = continuation ? undefined : yield* agents.baseline(cwd);
      return yield* dispatch(draft, target, baseline).pipe(
        dispatchLock.withPermits(1),
        Effect.uninterruptible,
      );
    }

    // Reserve this source and a unique branch before Git touches disk. A retry uses both IDs.
    return yield* Effect.gen(function* () {
      const preparing = yield* store.save(
        yield* transition(
          { ...draft, branch: run.branch ?? "task-loop-" + token },
          "developing",
          "preparing_workspace",
        ),
        run.revision,
      );
      const prepared = yield* Effect.gen(function* () {
        const path = yield* agents.prepareWorktree(context, preparing, action === "retry");
        const checkout = { ...context, cwd: path };
        const selection = yield* agents.resolve(checkout, preparing.config, false, preparing);
        const baseline = yield* agents.baseline(path);
        return { checkout, selection, baseline };
      }).pipe(Effect.result);
      // Git runs outside the dispatch lock. Respect stops and review-mode edits made meanwhile.
      return yield* Effect.gen(function* () {
        const latest = yield* store.get(preparing.id);
        if (!latest) return yield* new TaskLoopError({ code: "not_found" });
        if (latest.statusReason.code !== "preparing_workspace") return latest;
        if (Result.isFailure(prepared)) return yield* suspend(latest, prepared.failure);
        const { checkout, selection, baseline } = prepared.success;
        return yield* dispatch({ ...latest, ...selection }, checkout, baseline).pipe(
          Effect.catch((error) => suspend(latest, error)),
        );
      }).pipe(dispatchLock.withPermits(1));
    }).pipe(Effect.uninterruptible);
  });
  const dispatch = Effect.fn("TaskLoopService.dispatch")(function* (
    run: TaskLoopRun,
    target: Source,
    baseline: TaskLoopStore.WorkspaceBaseline | undefined,
  ) {
    if (!run.commandId) return yield* new TaskLoopError({ code: "invalid_phase" });
    if (baseline && run.branch && baseline.branch !== run.branch)
      return yield* new TaskLoopError({ code: "workspace_changed" });
    const pending = yield* transition(
      {
        ...run,
        worktreePath: run.config.useWorktree ? target.cwd : null,
        branch: run.branch ?? baseline?.branch ?? null,
      },
      "developing",
      "dispatch_pending",
    );
    yield* store.save(pending, run.revision, {
      workspace: target.cwd,
      ...(baseline ? { baseline } : {}),
    });
    const dispatched = yield* Effect.result(
      agents.launchExecutionThread(pending, target, baseline === undefined),
    );
    if (Result.isFailure(dispatched) && !(yield* agents.hasAcceptedReceipt(run.commandId))) {
      return yield* suspend(pending, dispatched.failure);
    }
    const latest = yield* store.get(pending.id);
    if (latest && latest.revision !== pending.revision) return latest;
    return yield* store.save(
      yield* transition(pending, "developing", "running"),
      pending.revision,
      { rememberRecipe: true },
    );
  });
  const launch = Effect.fn("TaskLoopService.launch")(function* (input: Launch) {
    if ("requirement" in input) {
      const { run, context } = yield* begin(input);
      return yield* execute(run, context);
    }
    const run = yield* current(input);
    if (run.phase !== "awaiting_card") return yield* new TaskLoopError({ code: "invalid_phase" });
    return yield* execute(run, yield* agents.source(run.sourceThreadId, run.projectId));
  });
  const setReviewMode = Effect.fn("TaskLoopService.setReviewMode")(function* (
    input: typeof TaskLoopSetReviewModeInput.Type,
  ) {
    const run = yield* current(input);
    if (["completed", "failed", "cancelled"].includes(run.phase))
      return yield* new TaskLoopError({ code: "invalid_phase" });
    if (agents.lockedDefaults.has("reviewMode"))
      yield* checkDefaults(yield* agents.source(run.sourceThreadId, run.projectId), input);
    const next = yield* transition(
      { ...run, config: { ...run.config, reviewMode: input.reviewMode } },
      run.phase,
      run.statusReason.code,
    );
    return yield* store.save(next, run.revision);
  }, dispatchLock.withPermits(1));
  const stop = Effect.fn("TaskLoopService.stop")(
    function* (input: Mutation, cancel: boolean) {
      const run = yield* current(input);
      if (
        run.phase === "completed" ||
        run.phase === "cancelled" ||
        (!cancel && (run.phase === "paused" || run.phase === "failed"))
      )
        return yield* new TaskLoopError({ code: "invalid_phase" });
      let next = run;
      if (run.phase === "developing") {
        const active = yield* agents.execution(run);
        if (active) {
          next = yield* store.save(
            yield* transition(run, run.phase, cancel ? "cancel_requested" : "pause_requested"),
            run.revision,
          );
          const stopped = yield* agents.interrupt(next, active);
          if (stopped.type === "interrupt_requested") {
            // The stop command is durable before the provider has stopped writing.
            return (yield* store.get(run.id)) ?? next;
          }
        }
      }
      const result = yield* store.save(
        yield* transition(
          next,
          cancel ? "cancelled" : "paused",
          cancel ? "user_cancelled" : "user_paused",
        ),
        next.revision,
      );
      if (run.phase === "challenging") yield* FiberMap.remove(jobs, run.id);
      return result;
    },
    dispatchLock.withPermits(1),
    Effect.uninterruptible,
  );
  const resume = Effect.fn("TaskLoopService.resume")(function* (input: Mutation) {
    const run = yield* current(input);
    if (run.phase !== "paused") return yield* new TaskLoopError({ code: "invalid_phase" });
    const context = yield* agents.source(run.sourceThreadId, run.projectId);
    if (!run.card) return yield* challenge(run, context);
    if (!run.executionThreadId)
      return yield* store.save(yield* transition(run, "awaiting_card", "card_ready"), run.revision);
    const previous = yield* agents.execution(run);
    if (!previous && run.commandId && (yield* agents.hasAcceptedReceipt(run.commandId)))
      return yield* new TaskLoopError({ code: "dispatch_failed" });
    if (
      previous &&
      !["interrupted", "cancelled", "failed", "rolled_back"].includes(previous.status)
    )
      return yield* new TaskLoopError({ code: "invalid_phase" });
    return yield* execute(run, context, previous ? "continue" : "retry");
  });
  return TaskLoopService.of({
    list: store.list,
    getByThread: store.getByThread,
    subscribe: store.subscribe,
    challenge: Effect.fn("TaskLoopService.startChallenge")(function* (input: Challenge) {
      const { run, context } = yield* begin(input);
      return yield* challenge(run, context, input.draftText);
    }),
    updateCard,
    launch,
    setReviewMode,
    pause: Effect.fn("TaskLoopService.pause")((input: Mutation) => stop(input, false)),
    cancel: Effect.fn("TaskLoopService.cancel")((input: Mutation) => stop(input, true)),
    resume,
  });
});
export const layer = Layer.effect(TaskLoopService, make);
