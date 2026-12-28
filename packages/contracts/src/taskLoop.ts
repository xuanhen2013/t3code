import * as Schema from "effect/Schema";
import {
  CommandId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonBlankString,
  PositiveInt,
  ProjectId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { RuntimeMode } from "./providerPolicy.ts";

export const TASK_CARD_DETAILS_MAX_LENGTH = 24_000;
const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(128));
const Line = TrimmedNonEmptyString.check(Schema.isMaxLength(640));
const Lines = Schema.Array(Line).check(Schema.isMaxLength(32));
const DeliveryTarget = Schema.Literals(["local_commit", "gitee_push", "pull_request"]);
export type TaskLoopDeliveryTarget = typeof DeliveryTarget.Type;
const ReviewMode = Schema.Literals(["auto", "manual"]);
export type TaskLoopReviewMode = typeof ReviewMode.Type;
const cardFields = {
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  goal: TrimmedNonEmptyString.check(Schema.isMaxLength(TASK_CARD_DETAILS_MAX_LENGTH)),
  // New cards describe scope in goal. Stored cards and option patches can still supply it.
  scope: Lines,
  nonGoals: Lines,
  codeAnchors: Schema.Array(
    Schema.Struct({
      path: Line,
      line: Schema.optionalKey(PositiveInt),
      note: Line,
    }),
  ).check(Schema.isMaxLength(24)),
  acceptance: Lines.check(Schema.isMinLength(1)),
  deliveryTarget: DeliveryTarget,
};

export const TaskCardContent = Schema.Struct(cardFields);
export type TaskCardContent = typeof TaskCardContent.Type;
export const TaskCard = Schema.Struct({
  ...cardFields,
  cardRevision: PositiveInt,
  cardDigest: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)),
});
export type TaskCard = typeof TaskCard.Type;

const CardPatch = Schema.Struct({
  title: Schema.optionalKey(cardFields.title),
  goal: Schema.optionalKey(cardFields.goal),
  scope: Schema.optionalKey(cardFields.scope),
  nonGoals: Schema.optionalKey(cardFields.nonGoals),
  codeAnchors: Schema.optionalKey(cardFields.codeAnchors),
  acceptance: Schema.optionalKey(cardFields.acceptance),
  deliveryTarget: Schema.optionalKey(DeliveryTarget),
});
export type TaskCardPatch = typeof CardPatch.Type;
const uniqueIds = Schema.makeFilter(
  (items: ReadonlyArray<{ readonly id: string }>) =>
    new Set(items.map((item) => item.id)).size === items.length,
);
const questionFields = {
  id: Id,
  question: Line,
  evidence: Line,
  impact: Line,
  options: Schema.Array(
    Schema.Struct({
      id: Id,
      label: Line,
      recommended: Schema.optionalKey(Schema.Boolean),
      cardPatch: Schema.optionalKey(CardPatch),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(5), uniqueIds),
};
const answerFields = {
  selectedOptionId: Schema.NullOr(Id),
  customNote: Schema.NullOr(TrimmedNonEmptyString.check(Schema.isMaxLength(2048))),
};
export const ChallengeQuestion = Schema.Struct({ ...questionFields, ...answerFields });
export type ChallengeQuestion = typeof ChallengeQuestion.Type;

// Answers, revisions and digests are owned by the service, never the model.
export const TaskLoopChallengeOutput = Schema.Struct({
  card: TaskCardContent,
  questions: Schema.Array(Schema.Struct(questionFields)).check(Schema.isMaxLength(4), uniqueIds),
});
export type TaskLoopChallengeOutput = typeof TaskLoopChallengeOutput.Type;

export const TaskLoopConfig = Schema.Struct({
  developerPresetId: Schema.NullOr(Id),
  reviewerPresetId: Schema.NullOr(Id),
  reviewMode: ReviewMode,
  deliveryTarget: DeliveryTarget,
  useWorktree: Schema.Boolean,
});
export type TaskLoopConfig = typeof TaskLoopConfig.Type;
const ConfigPatch = Schema.Struct({
  developerPresetId: Schema.optionalKey(Schema.NullOr(Id)),
  reviewerPresetId: Schema.optionalKey(Schema.NullOr(Id)),
  reviewMode: Schema.optionalKey(ReviewMode),
  deliveryTarget: Schema.optionalKey(DeliveryTarget),
  useWorktree: Schema.optionalKey(Schema.Boolean),
});
export type TaskLoopConfigPatch = typeof ConfigPatch.Type;

export const TaskLoopPhase = Schema.Literals([
  "challenging",
  "awaiting_card",
  "developing",
  "checking",
  "reviewing",
  "awaiting_decision",
  "delivering",
  "completed",
  "paused",
  "cancelled",
  "failed",
]);
export type TaskLoopPhase = typeof TaskLoopPhase.Type;
const FailureCode = Schema.Literals([
  "not_found",
  "revision_conflict",
  "workspace_busy",
  "invalid_phase",
  "invalid_answer",
  "unanswered",
  "source_unavailable",
  "message_unavailable",
  "project_unavailable",
  "workspace_unavailable",
  "workspace_changed",
  "preset_missing",
  "provider_unavailable",
  "model_unavailable",
  "isolation_unavailable",
  "invalid_output",
  "challenge_timeout",
  "challenge_failed",
  "dispatch_failed",
  "execution_failed",
  "execution_interrupted",
  "restart_interrupted",
  "storage_error",
  "permission_denied",
]);
export class TaskLoopError extends Schema.TaggedError<TaskLoopError>()("TaskLoopError", {
  code: FailureCode,
}) {
  // Native provider and schema errors may contain the entire conversation or credentials.
  static redact(code: TaskLoopError["code"]) {
    return () => new TaskLoopError({ code });
  }
}
const StatusReason = Schema.Struct({
  code: Schema.Union([
    FailureCode,
    Schema.Literals([
      "challenge_started",
      "card_ready",
      "preparing_workspace",
      "dispatch_pending",
      "running",
      "pause_requested",
      "cancel_requested",
      "user_paused",
      "user_cancelled",
      "execution_cancelled",
      "development_completed",
    ]),
  ]),
});
export const TaskLoopBadge = Schema.Struct({
  color: Schema.Literals(["amber", "blue", "violet", "green", "none"]),
  needsAttention: Schema.Boolean,
  round: PositiveInt,
  maxRounds: PositiveInt,
});
export type TaskLoopBadge = typeof TaskLoopBadge.Type;

export const TaskLoopRun = Schema.Struct({
  id: Id,
  revision: PositiveInt,
  projectId: ProjectId,
  sourceThreadId: ThreadId,
  throughMessageId: Schema.NullOr(MessageId),
  executionThreadId: Schema.NullOr(ThreadId),
  branch: Schema.optionalKey(Schema.NullOr(GitRefName)),
  worktreePath: Schema.optionalKey(Schema.NullOr(NonBlankString)),
  commandId: Schema.NullOr(CommandId),
  messageId: Schema.NullOr(MessageId),
  phase: TaskLoopPhase,
  statusReason: StatusReason,
  badge: TaskLoopBadge,
  config: TaskLoopConfig,
  developerSelection: Schema.NullOr(ModelSelection),
  reviewerSelection: Schema.NullOr(ModelSelection),
  runtimeMode: RuntimeMode,
  card: Schema.NullOr(TaskCard),
  questions: Schema.Array(ChallengeQuestion).check(Schema.isMaxLength(4), uniqueIds),
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
});
export type TaskLoopRun = typeof TaskLoopRun.Type;

export const TaskLoopStep = Schema.Struct({
  runId: Id,
  revision: PositiveInt,
  phase: TaskLoopPhase,
  statusReason: StatusReason,
  commandId: Schema.NullOr(CommandId),
  messageId: Schema.NullOr(MessageId),
  cardDigest: Schema.NullOr(TaskCard.fields.cardDigest),
  createdAt: IsoDateTime,
});
export type TaskLoopStep = typeof TaskLoopStep.Type;
export const TaskLoopProjectRecipe = Schema.Struct({
  projectId: ProjectId,
  config: TaskLoopConfig,
  updatedAt: IsoDateTime,
});
export type TaskLoopProjectRecipe = typeof TaskLoopProjectRecipe.Type;

export const TaskLoopListInput = Schema.Struct({ projectId: Schema.optionalKey(ProjectId) });
export const TaskLoopSnapshot = Schema.Struct({
  runs: Schema.Array(TaskLoopRun),
  projectRecipes: Schema.Array(TaskLoopProjectRecipe),
});
export type TaskLoopSnapshot = typeof TaskLoopSnapshot.Type;
export const TaskLoopEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), ...TaskLoopSnapshot.fields }),
  Schema.Struct({
    type: Schema.Literal("upsert"),
    run: TaskLoopRun,
    projectRecipe: Schema.optionalKey(TaskLoopProjectRecipe),
  }),
]);
export type TaskLoopEvent = typeof TaskLoopEvent.Type;
export const TaskLoopGetByThreadInput = Schema.Struct({ threadId: ThreadId });
const startFields = {
  requestId: Id,
  sourceThreadId: ThreadId,
  config: Schema.optionalKey(ConfigPatch),
};
export const TaskLoopChallengeInput = Schema.Struct({
  ...startFields,
  throughMessageId: Schema.optionalKey(MessageId),
  draftText: Schema.optionalKey(cardFields.goal),
});
export const TaskLoopMutationInput = Schema.Struct({ runId: Id, expectedRevision: PositiveInt });
export const TaskLoopUpdateCardInput = Schema.Struct({
  ...TaskLoopMutationInput.fields,
  card: Schema.optionalKey(CardPatch),
  answers: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Id, ...answerFields })).check(
      Schema.isMaxLength(4),
      uniqueIds,
    ),
  ),
  config: Schema.optionalKey(ConfigPatch),
});
export const TaskLoopLaunchInput = Schema.Union([
  TaskLoopMutationInput,
  Schema.Struct({
    ...startFields,
    requirement: cardFields.goal,
    title: Schema.optionalKey(cardFields.title),
  }),
]);
export const TaskLoopSetReviewModeInput = Schema.Struct({
  ...TaskLoopMutationInput.fields,
  reviewMode: ReviewMode,
});
