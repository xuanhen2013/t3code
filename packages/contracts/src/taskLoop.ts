import * as Schema from "effect/Schema";
import {
  CommandId,
  GitRefName,
  IsoDateTime,
  MessageId,
  NonBlankString,
  NonNegativeInt,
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
export const TaskLoopDeliveryTarget = Schema.Literals([
  "local_commit",
  "gitee_push",
  "pull_request",
]);
export type TaskLoopDeliveryTarget = typeof TaskLoopDeliveryTarget.Type;
const ReviewMode = Schema.Literals(["auto", "manual"]);
export type TaskLoopReviewMode = typeof ReviewMode.Type;
const uniqueIds = Schema.makeFilter(
  (items: ReadonlyArray<{ readonly id: string }>) =>
    new Set(items.map((item) => item.id)).size === items.length,
);
const FileScopes = Schema.Array(
  Line.check(
    Schema.makeFilter(
      (path) =>
        !/[\p{Cc}\\:*?[\]{}!]/u.test(path) &&
        path
          .split("/")
          .every(
            (part) =>
              part.length > 0 &&
              part === part.trim() &&
              !part.endsWith(".") &&
              !/^(?:\.git|git~1)$/i.test(part),
          ),
    ),
  ),
).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(8),
  Schema.makeFilter((paths) => new Set(paths).size === paths.length),
);
const Subtask = Schema.Struct({
  id: Id,
  title: TrimmedNonEmptyString.check(Schema.isMaxLength(160)),
  goal: TrimmedNonEmptyString.check(Schema.isMaxLength(2048)),
  fileScopes: FileScopes,
  developerPresetId: Schema.optionalKey(Schema.NullOr(Id)),
});
export const TaskLoopSubtasks = Schema.Array(Subtask).check(
  Schema.isMaxLength(3),
  uniqueIds,
  Schema.makeFilter((items) => {
    const scopes = items.map(({ fileScopes }) =>
      fileScopes.map((p) => p.normalize("NFC").toLowerCase()),
    );
    return scopes.every((paths, i) =>
      paths.every((a) =>
        scopes
          .slice(i + 1)
          .every((others) =>
            others.every((b) => a !== b && !a.startsWith(b + "/") && !b.startsWith(a + "/")),
          ),
      ),
    );
  }),
);
const cardFields = {
  subtasks: Schema.optionalKey(TaskLoopSubtasks),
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
  deliveryTarget: TaskLoopDeliveryTarget,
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
  subtasks: cardFields.subtasks,
  title: Schema.optionalKey(cardFields.title),
  goal: Schema.optionalKey(cardFields.goal),
  scope: Schema.optionalKey(cardFields.scope),
  nonGoals: Schema.optionalKey(cardFields.nonGoals),
  codeAnchors: Schema.optionalKey(cardFields.codeAnchors),
  acceptance: Schema.optionalKey(cardFields.acceptance),
  deliveryTarget: Schema.optionalKey(TaskLoopDeliveryTarget),
});
export type TaskCardPatch = typeof CardPatch.Type;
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
export const ChallengeQuestion = Schema.Struct({
  ...questionFields,
  ...answerFields,
  consensusCount: Schema.optionalKey(PositiveInt),
});
export type ChallengeQuestion = typeof ChallengeQuestion.Type;

// Answers, revisions and digests are owned by the service, never the model.
export const TaskLoopChallengeOutput = Schema.Struct({
  card: TaskCardContent,
  questions: Schema.Array(Schema.Struct(questionFields)).check(Schema.isMaxLength(4), uniqueIds),
});
export type TaskLoopChallengeOutput = typeof TaskLoopChallengeOutput.Type;

export const TaskLoopReviewerPresetIds = Schema.Array(Id).check(
  Schema.isMaxLength(3),
  Schema.makeFilter((ids) => new Set(ids).size === ids.length),
);

type ReviewerPresets = {
  readonly reviewerPresetIds?: readonly string[];
  readonly reviewerPresetId?: string | null;
};

export const taskLoopModelName = (slug: string) => slug.toLowerCase().split("/").at(-1)!;

// Resolve the patch before merging it. An old client setting only the single ID must
// replace the entire panel, including when it switches back to automatic selection.
export function reviewerPresets(input?: ReviewerPresets, fallback?: ReviewerPresets) {
  const source =
    input?.reviewerPresetIds !== undefined || input?.reviewerPresetId !== undefined
      ? input
      : fallback;
  const reviewerPresetIds =
    source?.reviewerPresetIds !== undefined
      ? [...new Set(source.reviewerPresetIds)].slice(0, 3)
      : source?.reviewerPresetId
        ? [source.reviewerPresetId]
        : [];
  return { reviewerPresetIds, reviewerPresetId: reviewerPresetIds[0] ?? null };
}

export const TaskLoopConfig = Schema.Struct({
  developerPresetId: Schema.NullOr(Id),
  reviewerPresetId: Schema.NullOr(Id),
  reviewerPresetIds: Schema.optionalKey(TaskLoopReviewerPresetIds),
  reviewMode: ReviewMode,
  deliveryTarget: TaskLoopDeliveryTarget,
  useWorktree: Schema.Boolean,
});
export type TaskLoopConfig = typeof TaskLoopConfig.Type;
const ConfigPatch = Schema.Struct({
  developerPresetId: Schema.optionalKey(Schema.NullOr(Id)),
  reviewerPresetId: Schema.optionalKey(Schema.NullOr(Id)),
  reviewerPresetIds: Schema.optionalKey(TaskLoopReviewerPresetIds),
  reviewMode: Schema.optionalKey(ReviewMode),
  deliveryTarget: Schema.optionalKey(TaskLoopDeliveryTarget),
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
  "no_changes",
  "workspace_changed",
  "gitee_remote_unavailable",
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
export const TaskLoopStatusReason = Schema.Struct({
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
      "checking",
      "reviewing",
      "delivering",
      "subtask_scope_violation",
      "subtask_merge_conflict",
      "test_protected",
      "checks_failed",
      "checks_unconfigured",
      "review_decision",
      "manual_review",
      "circuit_breaker",
      "review_failed",
      "review_timeout",
      "snapshot_incomplete",
      "ready_to_commit",
      "commit_failed",
      "push_failed",
      "delivered_local",
      "delivered_gitee",
      "ready_for_pr",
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

const FilePath = NonBlankString.check(Schema.isMaxLength(4096));
const Note = TrimmedNonEmptyString.check(Schema.isMaxLength(2048));
const Oid = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
export const TaskLoopCandidateSnapshot = Schema.Struct({
  id: Id,
  round: PositiveInt,
  baseSha: Oid,
  headSha: Oid,
  treeOid: Oid,
  matchesHead: Schema.optionalKey(Schema.Boolean),
  diffDigest: TaskCard.fields.cardDigest,
  changedPaths: Schema.Array(FilePath),
  truncated: Schema.Boolean,
  incompleteReason: Schema.optionalKey(Schema.NullOr(Line)),
  createdAt: IsoDateTime,
});
export type TaskLoopCandidateSnapshot = typeof TaskLoopCandidateSnapshot.Type;

export const TaskLoopTestProtectionViolation = Schema.Struct({
  id: Id,
  path: FilePath,
  kind: Schema.Literals([
    "deleted_test",
    "renamed_test",
    "skipped_test",
    "weakened_assertion",
    "modified_existing_test",
    "modified_gate_config",
    "modified_check_script",
  ]),
  summary: Line,
  line: Schema.optionalKey(PositiveInt),
  revertible: Schema.Boolean,
});
export type TaskLoopTestProtectionViolation = typeof TaskLoopTestProtectionViolation.Type;

export const TaskLoopLocalCheckResult = Schema.Struct({
  id: Id,
  name: Line,
  command: Schema.String.check(Schema.isMaxLength(2048)),
  snapshotId: Id,
  round: PositiveInt,
  exitCode: Schema.NullOr(Schema.Int),
  timedOut: Schema.Boolean,
  passed: Schema.Boolean,
  durationMs: NonNegativeInt,
  outputTail: Schema.String.check(Schema.isMaxLength(4096)),
});
export type TaskLoopLocalCheckResult = typeof TaskLoopLocalCheckResult.Type;

const findingFields = {
  kind: Schema.Literals(["defect", "drift", "decision"]),
  severity: Schema.Literals(["high", "medium", "low"]),
  path: FilePath,
  side: Schema.Literals(["old", "new"]),
  line: PositiveInt,
  endLine: Schema.optionalKey(PositiveInt),
  title: Line,
  reason: Note,
  impact: Note,
  taskAnchor: Schema.optionalKey(Line),
  optionA: Schema.optionalKey(Line),
  optionB: Schema.optionalKey(Line),
};
export const TaskLoopReviewOutput = Schema.Struct({
  findings: Schema.Array(Schema.Struct(findingFields)).check(Schema.isMaxLength(32)),
});
const UserDisposition = Schema.Literals([
  "fix",
  "ignore",
  "false_positive",
  "choose_a",
  "choose_b",
]);
export const TaskLoopReviewFinding = Schema.Struct({
  ...findingFields,
  id: Id,
  round: PositiveInt,
  snapshotId: Id,
  cardRevision: PositiveInt,
  reviewerSelection: ModelSelection,
  reviewers: Schema.optionalKey(Schema.Array(ModelSelection)),
  disposition: Schema.Union([UserDisposition, Schema.Literals(["open", "resolved"])]),
  dispositionNote: Schema.optionalKey(Schema.NullOr(Note)),
  resolvedInRound: Schema.optionalKey(Schema.NullOr(PositiveInt)),
});
export type TaskLoopReviewFinding = typeof TaskLoopReviewFinding.Type;

export const TaskLoopDeliveryReceipt = Schema.Struct({
  target: TaskLoopDeliveryTarget,
  snapshotId: Id,
  commitSha: Schema.NullOr(Oid),
  treeOid: Schema.NullOr(Oid),
  branch: Schema.NullOr(GitRefName),
  pushedRemote: Schema.NullOr(Line),
  prSummaryMarkdown: Schema.NullOr(Schema.String),
  completedAt: IsoDateTime,
});
export type TaskLoopDeliveryReceipt = typeof TaskLoopDeliveryReceipt.Type;

const ReviewReceipt = Schema.Struct({
  selection: ModelSelection,
  stage: Schema.Literals(["challenge", "review"]),
  status: Schema.Literals(["running", "succeeded", "failed", "timed_out", "skipped"]),
  threadId: Schema.optionalKey(ThreadId),
  skipReason: Schema.optionalKey(
    Schema.Literals([
      "same_as_developer",
      "provider_unavailable",
      "model_unavailable",
      "permission_denied",
    ]),
  ),
});
export type TaskLoopReviewReceipt = typeof ReviewReceipt.Type;

const SubtaskRun = Schema.Struct({
  id: Id,
  title: Subtask.fields.title,
  fileScopes: FileScopes,
  developerPresetId: Schema.NullOr(Id),
  developerSelection: ModelSelection,
  runtimeMode: Schema.optionalKey(RuntimeMode),
  executionThreadId: ThreadId,
  branch: GitRefName,
  worktreePath: Schema.NullOr(NonBlankString),
  commandId: CommandId,
  messageId: MessageId,
  status: Schema.Literals(["pending", "running", "completed", "failed", "paused", "cancelled"]),
  changedPaths: Schema.Array(FilePath),
  scopeViolationPaths: Schema.optionalKey(Schema.Array(FilePath)),
  treeOid: Schema.optionalKey(Oid),
});
export type TaskLoopSubtaskRun = typeof SubtaskRun.Type;

export const TaskLoopRun = Schema.Struct({
  reviewOrigin: Schema.optionalKey(Schema.Literals(["working_tree", "branch"])),
  subtaskRuns: Schema.optionalKey(Schema.Array(SubtaskRun).check(Schema.isMaxLength(3), uniqueIds)),
  subtaskConflictPaths: Schema.optionalKey(Schema.Array(FilePath)),
  integratedTreeOid: Schema.optionalKey(Oid),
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
  statusReason: TaskLoopStatusReason,
  badge: TaskLoopBadge,
  latestSnapshot: Schema.optionalKey(Schema.NullOr(TaskLoopCandidateSnapshot)),
  protectionViolations: Schema.optionalKey(Schema.Array(TaskLoopTestProtectionViolation)),
  localChecks: Schema.optionalKey(Schema.Array(TaskLoopLocalCheckResult)),
  findings: Schema.optionalKey(Schema.Array(TaskLoopReviewFinding)),
  deliveryReceipt: Schema.optionalKey(Schema.NullOr(TaskLoopDeliveryReceipt)),
  guidedRound: Schema.optionalKey(Schema.Boolean),
  autoFixCounts: Schema.optionalKey(
    Schema.Struct({
      check: NonNegativeInt,
      review: NonNegativeInt,
      total: NonNegativeInt,
    }),
  ),
  allowedTestPaths: Schema.optionalKey(Schema.Array(FilePath)),
  config: TaskLoopConfig,
  developerSelection: Schema.NullOr(ModelSelection),
  reviewerSelection: Schema.NullOr(ModelSelection),
  reviewerSelections: Schema.optionalKey(Schema.Array(ModelSelection)),
  reviewPanel: Schema.optionalKey(Schema.Array(ReviewReceipt)),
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
  statusReason: TaskLoopStatusReason,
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
  allowedTestPaths: Schema.optionalKey(Schema.Array(FilePath).check(Schema.isMaxLength(128))),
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
    mode: Schema.Literal("review_changes"),
    note: Schema.optionalKey(cardFields.goal),
    title: Schema.optionalKey(cardFields.title),
  }),
  Schema.Struct({
    ...startFields,
    requirement: cardFields.goal,
    allowedTestPaths: Schema.optionalKey(Schema.Array(FilePath).check(Schema.isMaxLength(128))),
    title: Schema.optionalKey(cardFields.title),
  }),
]);
export const TaskLoopSetReviewModeInput = Schema.Struct({
  ...TaskLoopMutationInput.fields,
  reviewMode: ReviewMode,
});

export const TaskLoopResolveDecisionInput = Schema.Union([
  Schema.Struct({
    ...TaskLoopMutationInput.fields,
    kind: Schema.Literal("resolve_subtask_issue"),
    action: Schema.Literals(["resolve_with_lead", "retry_single"]),
  }),
  Schema.Struct({
    ...TaskLoopMutationInput.fields,
    kind: Schema.Literal("revert_tests_and_fix"),
    paths: Schema.optionalKey(Schema.Array(FilePath).check(Schema.isMinLength(1))),
  }),
  Schema.Struct({
    ...TaskLoopMutationInput.fields,
    kind: Schema.Literal("allow_test_changes"),
    note: Schema.optionalKey(Note),
  }),
  Schema.Struct({
    ...TaskLoopMutationInput.fields,
    kind: Schema.Literal("review_response"),
    snapshotId: Id,
    action: Schema.Literals(["fix_selected", "proceed_delivery", "stop_here"]),
    dispositions: Schema.Array(
      Schema.Struct({
        findingId: Id,
        disposition: UserDisposition,
        note: Schema.optionalKey(Note),
      }),
    ).check(Schema.isMaxLength(3 * 32)),
    userGuidance: Schema.optionalKey(Note),
  }),
  Schema.Struct({
    ...TaskLoopMutationInput.fields,
    kind: Schema.Literal("confirm_delivery"),
    action: Schema.Literals(["commit_now", "commit_and_push", "stop_here"]),
  }),
]);
export type TaskLoopResolveDecisionInput = typeof TaskLoopResolveDecisionInput.Type;
