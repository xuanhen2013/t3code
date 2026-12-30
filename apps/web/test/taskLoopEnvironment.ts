import { MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ModelPreset } from "@t3tools/contracts/settings";
import {
  TaskLoopError,
  type TaskCard,
  type TaskLoopChallengeInput,
  type TaskLoopEvent,
  type TaskLoopLaunchInput,
  type TaskLoopMutationInput,
  type TaskLoopResolveDecisionInput,
  type TaskLoopRun,
  type TaskLoopSetReviewModeInput,
  type TaskLoopUpdateCardInput,
} from "@t3tools/contracts/taskLoop";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { answerRpc, PROJECT_ID } from "./fakeEnvironment";

const at = "2026-11-01T00:00:00.000Z";

export const developerPreset: ModelPreset = {
  id: "browser-developer",
  alias: "Astra",
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  options: [],
};
export const reviewerPreset: ModelPreset = {
  id: "browser-reviewer",
  alias: "Review",
  providerInstanceId: ProviderInstanceId.make("claudeAgent"),
  model: "claude-opus-4-6",
  options: [],
};

export const taskCard: TaskCard = {
  title: "为侧栏添加任务状态筛选",
  goal: "筛选规则\n按任务状态筛选线程，保持原有排序。\n\n兼容处理\n没有状态的旧线程仍显示在「全部」中。",
  scope: [],
  nonGoals: ["不更改服务端存储"],
  codeAnchors: [{ path: "apps/web/src/components/Sidebar.tsx", note: "线程侧栏入口" }],
  acceptance: ["不同状态的任务可以准确筛选"],
  deliveryTarget: "local_commit",
  cardRevision: 1,
  cardDigest: "a".repeat(64),
};

export function taskLoopRun(
  sourceThreadId: ThreadId,
  overrides: Partial<TaskLoopRun> = {},
): TaskLoopRun {
  return {
    id: `loop-${sourceThreadId}`,
    revision: 1,
    projectId: PROJECT_ID,
    sourceThreadId,
    throughMessageId: null,
    executionThreadId: null,
    commandId: null,
    messageId: null,
    phase: "awaiting_card",
    statusReason: { code: "card_ready" },
    badge: { color: "amber", needsAttention: true, round: 1, maxRounds: 2 },
    config: {
      developerPresetId: developerPreset.id,
      reviewerPresetId: reviewerPreset.id,
      reviewMode: "auto",
      deliveryTarget: "local_commit",
      useWorktree: false,
    },
    developerSelection: {
      instanceId: developerPreset.providerInstanceId,
      model: developerPreset.model,
    },
    reviewerSelection: {
      instanceId: reviewerPreset.providerInstanceId,
      model: reviewerPreset.model,
    },
    runtimeMode: "full-access",
    card: taskCard,
    questions: [
      {
        id: "scope",
        question: "需要保留已有筛选条件吗？",
        evidence: "现有侧栏支持项目筛选",
        impact: "覆盖原条件会打断用户工作",
        options: [
          {
            id: "keep",
            label: "保留并组合已有筛选",
            recommended: true,
            cardPatch: { goal: `${taskCard.goal}\n保留已有的项目筛选条件。` },
          },
          { id: "replace", label: "替换已有筛选" },
        ],
        selectedOptionId: null,
        customNote: null,
      },
    ],
    createdAt: at,
    updatedAt: at,
    ...overrides,
  };
}

export function historyThrough(threadId: ThreadId, turns: number): MessageId {
  return MessageId.make(`${threadId}-assistant-${turns - 1}`);
}

// The app registry retains live subscriptions across app mounts; reset all of them for each test.
const subscribers = new Set<Queue.Queue<TaskLoopEvent>>();

/** Simulates the task-loop RPC boundary while keeping the app's real environment atoms. */
export function installTaskLoops(
  initialRuns: ReadonlyArray<TaskLoopRun> = [],
  created: (threadId: ThreadId) => boolean = () => false,
  challengeResult: (
    input: typeof TaskLoopChallengeInput.Type,
    index: number,
  ) => Partial<TaskLoopRun> = () => ({}),
  holdRefreshedChallengeFeed = false,
  reviewOrigin: "working_tree" | "branch" = "working_tree",
) {
  let runs = [...initialRuns];
  let heldChallengeEvents: TaskLoopRun[] = [];
  const requests = new Set<string>();
  for (const queue of subscribers) {
    Effect.runSync(Queue.offer(queue, { type: "snapshot", runs, projectRecipes: [] }));
  }
  const calls = {
    challenge: [] as Array<{
      input: typeof TaskLoopChallengeInput.Type;
      created: boolean;
      runId: string | null;
    }>,
    update: [] as Array<typeof TaskLoopUpdateCardInput.Type>,
    launch: [] as Array<{ input: typeof TaskLoopLaunchInput.Type; created: boolean }>,
    mode: [] as Array<typeof TaskLoopSetReviewModeInput.Type>,
    pause: [] as Array<typeof TaskLoopMutationInput.Type>,
    resume: [] as Array<typeof TaskLoopMutationInput.Type>,
    cancel: [] as Array<typeof TaskLoopMutationInput.Type>,
    resolve: [] as Array<TaskLoopResolveDecisionInput>,
    order: [] as Array<"challenge" | "update" | "launch" | "cancel">,
  };
  const publish = (run: TaskLoopRun) => {
    runs = [run, ...runs.filter((entry) => entry.id !== run.id)];
    for (const queue of subscribers) {
      Effect.runSync(Queue.offer(queue, { type: "upsert", run }));
    }
  };
  const current = (input: {
    runId: string;
    expectedRevision: number;
  }): Effect.Effect<TaskLoopRun, TaskLoopError> => {
    const run = runs.find((entry) => entry.id === input.runId);
    if (!run) return Effect.fail(new TaskLoopError({ code: "not_found" }));
    if (run.revision !== input.expectedRevision)
      return Effect.fail(new TaskLoopError({ code: "revision_conflict" }));
    return Effect.succeed(run);
  };
  const begin = (input: {
    sourceThreadId: ThreadId;
    requestId: string;
  }): Effect.Effect<string, TaskLoopError> => {
    const key = JSON.stringify([input.sourceThreadId, input.requestId]);
    if (requests.has(key)) return Effect.fail(new TaskLoopError({ code: "revision_conflict" }));
    if (
      runs.some(
        (run) =>
          run.sourceThreadId === input.sourceThreadId &&
          !["completed", "failed", "cancelled"].includes(run.phase),
      )
    )
      return Effect.fail(new TaskLoopError({ code: "revision_conflict" }));
    requests.add(key);
    return Effect.succeed(`browser-${requests.size}-${input.requestId}`);
  };

  const stack = new DisposableStack();
  stack.use(
    answerRpc(WS_METHODS.taskLoopSubscribe, () =>
      Stream.unwrap(
        Effect.gen(function* () {
          const queue = yield* Queue.unbounded<TaskLoopEvent>();
          yield* Queue.offer(queue, { type: "snapshot", runs, projectRecipes: [] });
          subscribers.add(queue);
          yield* Effect.addFinalizer(() => Effect.sync(() => void subscribers.delete(queue)));
          return Stream.fromQueue(queue);
        }),
      ),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.taskLoopChallenge, (input: typeof TaskLoopChallengeInput.Type) =>
      Effect.suspend(() => {
        const index = calls.challenge.length;
        const call = {
          input,
          created: created(input.sourceThreadId),
          runId: null as string | null,
        };
        calls.challenge.push(call);
        calls.order.push("challenge");
        return begin(input).pipe(
          Effect.map((id) => {
            call.runId = id;
            const started = taskLoopRun(input.sourceThreadId, {
              id,
              revision: 1,
              phase: "challenging",
              statusReason: { code: "challenge_started" },
              badge: { color: "blue", needsAttention: false, round: 1, maxRounds: 2 },
              card: null,
              questions: [],
              throughMessageId: input.throughMessageId ?? null,
              config: { ...taskLoopRun(input.sourceThreadId).config, ...input.config },
            });
            const ready = taskLoopRun(input.sourceThreadId, {
              ...started,
              revision: 2,
              phase: "awaiting_card",
              statusReason: { code: "card_ready" },
              badge: { color: "amber", needsAttention: true, round: 1, maxRounds: 2 },
              card: taskCard,
              questions: taskLoopRun(input.sourceThreadId).questions,
              ...challengeResult(input, index),
            });
            // Like the service, the RPC returns the started revision; the feed delivers the card.
            // A held refresh models the response arriving before either new-run feed event.
            if (holdRefreshedChallengeFeed && index > 0) {
              runs = [started, ...runs.filter((entry) => entry.id !== started.id)];
              heldChallengeEvents = [started, ready];
            } else {
              publish(started);
              publish(ready);
            }
            return started;
          }),
        );
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.taskLoopUpdateCard, (input: typeof TaskLoopUpdateCardInput.Type) =>
      Effect.suspend(() => {
        calls.update.push(input);
        calls.order.push("update");
        return current(input).pipe(
          Effect.map((run) => {
            const updated: TaskLoopRun = {
              ...run,
              revision: run.revision + 1,
              card: run.card && {
                ...run.card,
                ...input.card,
                cardRevision: run.card.cardRevision + 1,
                cardDigest: "b".repeat(64),
              },
              config: { ...run.config, ...input.config },
              questions: run.questions.map((question) => {
                const answer = input.answers?.find((entry) => entry.id === question.id);
                return answer ? { ...question, ...answer } : question;
              }),
            };
            // Deliberately hold the subscription update: launch must use this response's revision.
            runs = [updated, ...runs.filter((entry) => entry.id !== updated.id)];
            return updated;
          }),
        );
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.taskLoopLaunch, (input: typeof TaskLoopLaunchInput.Type) =>
      Effect.suspend(() => {
        calls.launch.push({
          input,
          created: "sourceThreadId" in input && created(input.sourceThreadId),
        });
        calls.order.push("launch");
        const directReview = "mode" in input && input.mode === "review_changes";
        const runEffect: Effect.Effect<TaskLoopRun, TaskLoopError> =
          "runId" in input
            ? current(input)
            : begin(input).pipe(
                Effect.map((id) =>
                  taskLoopRun(input.sourceThreadId, {
                    id,
                    card: directReview
                      ? {
                          ...taskCard,
                          title:
                            reviewOrigin === "branch"
                              ? "Review branch changes"
                              : "Review uncommitted changes",
                          goal:
                            "note" in input && input.note ? input.note : "Review current changes",
                          scope: ["task/closed-loop", "src/source-only.ts"],
                          nonGoals: [],
                          codeAnchors: [],
                          acceptance: ["Check the current changes for defects and regressions."],
                        }
                      : { ...taskCard, goal: "requirement" in input ? input.requirement : "" },
                    questions: [],
                    config: { ...taskLoopRun(input.sourceThreadId).config, ...input.config },
                    ...(directReview ? { reviewOrigin } : {}),
                  }),
                ),
              );
        return runEffect.pipe(
          Effect.map((run) => {
            const launched: TaskLoopRun = {
              ...run,
              revision: run.revision + 1,
              phase: directReview ? "checking" : "developing",
              statusReason: { code: directReview ? "checking" : "running" },
              badge: { ...run.badge, color: "blue", needsAttention: false },
              executionThreadId: directReview
                ? null
                : ThreadId.make(`${run.sourceThreadId}-execution`),
            };
            publish(launched);
            return launched;
          }),
        );
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.taskLoopSetReviewMode, (input: typeof TaskLoopSetReviewModeInput.Type) =>
      Effect.suspend(() => {
        calls.mode.push(input);
        return current(input).pipe(
          Effect.map((run) => {
            const next = {
              ...run,
              revision: run.revision + 1,
              config: { ...run.config, reviewMode: input.reviewMode },
            };
            publish(next);
            return next;
          }),
        );
      }),
    ),
  );
  stack.use(
    answerRpc(WS_METHODS.taskLoopResolveDecision, (input: TaskLoopResolveDecisionInput) =>
      Effect.suspend(() => {
        calls.resolve.push(input);
        return current(input).pipe(
          Effect.flatMap((run) => {
            if (input.kind === "review_response" && input.snapshotId !== run.latestSnapshot?.id)
              return Effect.fail(new TaskLoopError({ code: "revision_conflict" }));
            const stop = "action" in input && input.action === "stop_here";
            const localAfterFailedPush =
              input.kind === "confirm_delivery" &&
              input.action === "commit_now" &&
              run.statusReason.code === "push_failed" &&
              run.deliveryReceipt;
            const phase: TaskLoopRun["phase"] = stop
              ? "paused"
              : localAfterFailedPush
                ? "completed"
                : input.kind === "confirm_delivery" ||
                    (input.kind === "review_response" && input.action === "proceed_delivery")
                  ? "delivering"
                  : input.kind === "allow_test_changes"
                    ? "checking"
                    : "developing";
            const next: TaskLoopRun = {
              ...run,
              revision: run.revision + 1,
              phase,
              statusReason: {
                code: stop
                  ? "user_paused"
                  : localAfterFailedPush
                    ? "delivered_local"
                    : phase === "delivering"
                      ? "delivering"
                      : phase === "checking"
                        ? "checking"
                        : "running",
              },
              ...(localAfterFailedPush
                ? { deliveryReceipt: { ...localAfterFailedPush, target: "local_commit" as const } }
                : {}),
              ...(input.kind === "allow_test_changes"
                ? {
                    allowedTestPaths: [
                      ...new Set([
                        ...(run.allowedTestPaths ?? []),
                        ...(run.protectionViolations ?? []).map((item) => item.path),
                      ]),
                    ],
                  }
                : {}),
              ...(input.kind === "review_response" && !stop
                ? {
                    findings: (run.findings ?? []).map((finding) => {
                      const choice = input.dispositions.find(
                        (item) => item.findingId === finding.id,
                      );
                      return choice
                        ? {
                            ...finding,
                            disposition: choice.disposition,
                            dispositionNote: choice.note?.trim() || null,
                          }
                        : finding;
                    }),
                  }
                : {}),
            };
            publish(next);
            return Effect.succeed(next);
          }),
        );
      }),
    ),
  );
  const mutation = (
    method: string,
    recorded: Array<typeof TaskLoopMutationInput.Type>,
    phase: "paused" | "developing" | "cancelled",
  ) =>
    stack.use(
      answerRpc(method, (input: typeof TaskLoopMutationInput.Type) =>
        Effect.suspend(() => {
          recorded.push(input);
          if (phase === "cancelled") calls.order.push("cancel");
          return current(input).pipe(
            Effect.map((run) => {
              const rechecking =
                method === WS_METHODS.taskLoopResume && run.phase === "awaiting_decision";
              const next: TaskLoopRun = {
                ...run,
                revision: run.revision + 1,
                phase: rechecking ? "checking" : phase,
                statusReason: {
                  code: rechecking
                    ? "checking"
                    : phase === "paused"
                      ? "user_paused"
                      : phase === "cancelled"
                        ? "user_cancelled"
                        : "running",
                },
              };
              publish(next);
              return next;
            }),
          );
        }),
      ),
    );
  mutation(WS_METHODS.taskLoopPause, calls.pause, "paused");
  mutation(WS_METHODS.taskLoopResume, calls.resume, "developing");
  mutation(WS_METHODS.taskLoopCancel, calls.cancel, "cancelled");

  return {
    calls,
    publish,
    runs: () => runs,
    releaseChallengeFeed: () => {
      for (const run of heldChallengeEvents) publish(run);
      heldChallengeEvents = [];
    },
    [Symbol.dispose]: () => stack.dispose(),
  };
}
