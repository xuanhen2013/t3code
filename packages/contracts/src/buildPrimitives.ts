import * as Effect from "effect/Effect";
import { ProviderInteractionMode, RuntimeMode } from "./providerPolicy.ts";
import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2PendingRuntimeRequestSummary } from "./orchestrationV2.ts";

export const CapabilityId = TrimmedNonEmptyString.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9_-]{1,31}$/),
);
export type CapabilityId = typeof CapabilityId.Type;

export const WorkerProfile = Schema.Struct({
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  primary: Schema.NullOr(ModelSelection),
  fallbacks: Schema.Array(ModelSelection).pipe(Schema.withDecodingDefault(Effect.succeed([]))),
  runtimeMode: Schema.optionalKey(RuntimeMode),
  interactionMode: Schema.optionalKey(ProviderInteractionMode),
  workspace: Schema.Literals(["isolated", "shared"]),
  writePolicy: Schema.Literals(["allow", "reject-changes"]),
  allowedPaths: Schema.Array(TrimmedNonEmptyString),
  tools: Schema.Struct({
    browser: Schema.Boolean,
    device: Schema.Boolean,
    delegate: Schema.Boolean,
  }),
  instructions: Schema.optionalKey(Schema.String),
});
export type WorkerProfile = typeof WorkerProfile.Type;

export const CapabilityEnforcementTier = Schema.Literals([
  "server_enforced",
  "provider_enforced",
  "post_run_audit",
  "advisory_prompt",
]);
export type CapabilityEnforcementTier = typeof CapabilityEnforcementTier.Type;

export const CapabilityHealthStatus = Schema.Literals([
  "ready",
  "provider_disabled",
  "unauthenticated",
  "provider_error",
  "model_unavailable",
  "fallback_active",
  "no_runnable_model",
]);
export type CapabilityHealthStatus = typeof CapabilityHealthStatus.Type;

const Id = TrimmedNonEmptyString;
const Ids = Schema.Array(Id);
const Entries = Schema.Record(Schema.String, Schema.String);

const GateCommand = Schema.Struct({
  executable: TrimmedNonEmptyString,
  args: Schema.Array(Schema.String),
  cwd: Schema.Literals(["integration", "parent", "worktree"]),
});

const NodeFields = { id: Id, title: TrimmedNonEmptyString, dependsOn: Ids };
export const TeamDagNode = Schema.Union([
  Schema.Struct({
    ...NodeFields,
    kind: Schema.Literal("agent"),
    capability: CapabilityId,
    task: TrimmedNonEmptyString,
    isolation: Schema.Literals(["worktree", "shared"]),
    sourceDependsOn: Schema.optionalKey(Ids),
    reads: Schema.optionalKey(Ids),
    allowedPathsOverride: Schema.optionalKey(Ids),
    maxReworks: Schema.optionalKey(NonNegativeInt),
  }),
  Schema.Struct({
    ...NodeFields,
    kind: Schema.Literal("gate"),
    gateId: Schema.optionalKey(Id),
    command: Schema.optionalKey(GateCommand),
    onFailure: Schema.optionalKey(Schema.Struct({ rework: Ids, maxReworks: NonNegativeInt })),
    repeatable: Schema.optionalKey(Schema.Boolean),
  }),
]);
export type TeamDagNode = typeof TeamDagNode.Type;

export const TeamWorkerOutput = Schema.Struct({
  status: Schema.Literals(["success", "blocked", "failed"]),
  basedOnReqVersion: PositiveInt,
  summary: Schema.String,
  facts: Schema.optionalKey(Entries),
  artifacts: Schema.optionalKey(Ids),
  risks: Schema.optionalKey(Schema.Array(Schema.String)),
  requestedChanges: Schema.optionalKey(Schema.Array(Schema.String)),
});
export type TeamWorkerOutput = typeof TeamWorkerOutput.Type;

export const TeamRunStatus = Schema.Literals([
  "planning",
  "running",
  "verifying",
  "merging",
  "paused",
  "paused_conflict",
  "paused_dirty_parent",
  "paused_approval",
  "completed",
  "cancelled",
  "failed",
]);
export type TeamRunStatus = typeof TeamRunStatus.Type;

export const TeamNodeState = Schema.Struct({
  status: Schema.Literals([
    "pending",
    "running",
    "blocked",
    "succeeded",
    "failed",
    "cancelled",
    "skipped",
  ]),
  childThreadId: Schema.NullOr(ThreadId),
  resolvedModel: Schema.NullOr(ModelSelection),
  basedOnReqVersion: PositiveInt,
  stale: Schema.Boolean,
  attempt: NonNegativeInt,
  reworkCount: NonNegativeInt,
  startedAt: Schema.NullOr(IsoDateTime),
  completedAt: Schema.NullOr(IsoDateTime),
  output: Schema.optionalKey(TeamWorkerOutput),
  gate: Schema.optionalKey(
    Schema.Struct({
      artifactId: Id,
      outputBytes: NonNegativeInt,
      tailPreview: Schema.String,
      exitCode: Schema.optionalKey(Schema.Int),
    }),
  ),
});
export type TeamNodeState = typeof TeamNodeState.Type;

export const TeamPendingWorkerRequest = Schema.Struct({
  childThreadId: ThreadId,
  requestId: RuntimeRequestId,
  kind: OrchestrationV2PendingRuntimeRequestSummary.fields.kind,
  createdAt: IsoDateTime,
  blocking: Schema.optionalKey(Schema.Boolean),
  userOnly: Schema.optionalKey(Schema.Boolean),
});
export type TeamPendingWorkerRequest = typeof TeamPendingWorkerRequest.Type;

const RepositoryPublishState = Schema.Struct({
  root: Schema.String,
  baseHeadSha: Id,
  integratedSha: Schema.NullOr(Id),
  dirtyParentFiles: Schema.Array(Schema.String),
  published: Schema.Boolean,
});
const PublishFields = {
  dirtyParentFiles: Schema.Array(Schema.String),
  repositories: Schema.optionalKey(Schema.Array(RepositoryPublishState)),
};
const ActionFields = { actionId: Id, digest: Id };
export const TeamPendingAction = Schema.Union([
  Schema.Struct({
    ...ActionFields,
    kind: Schema.Literal("gate_command"),
    nodeId: Id,
    ...GateCommand.fields,
  }),
  Schema.Struct({
    ...ActionFields,
    kind: Schema.Literal("publish_checkout"),
    ...PublishFields,
  }),
]);
export type TeamPendingAction = typeof TeamPendingAction.Type;

export const TeamPublishOutcome = Schema.Literals([
  "published",
  "partial",
  "patch_kept",
  "conflict",
  "none",
]);
export type TeamPublishOutcome = typeof TeamPublishOutcome.Type;

export const TeamAttemptRecord = Schema.Struct({
  attemptSeq: PositiveInt,
  nodeId: Id,
  attempt: PositiveInt,
  status: Schema.Literals(["blocked", "succeeded", "failed", "cancelled", "skipped"]),
  reqVersion: PositiveInt,
  childThreadId: TeamNodeState.fields.childThreadId,
  resolvedModel: TeamNodeState.fields.resolvedModel,
  startedAt: TeamNodeState.fields.startedAt,
  completedAt: IsoDateTime,
  reason: Schema.NullOr(Schema.String),
  reworkCount: NonNegativeInt,
  diffStats: Schema.optionalKey(
    Schema.Struct({
      filesChanged: NonNegativeInt,
      additions: NonNegativeInt,
      deletions: NonNegativeInt,
    }),
  ),
});
export type TeamAttemptRecord = typeof TeamAttemptRecord.Type;

export const TeamTimelineEvent = Schema.Struct({
  seq: PositiveInt,
  at: IsoDateTime,
  kind: Schema.Literals([
    "run_started",
    "user_change_submitted",
    "spec_amended",
    "node_rework_triggered",
    "merge_started",
    "merge_completed",
    "merge_conflict",
    "gate_started",
    "gate_finished",
    "publish_outcome",
    "run_terminal",
  ]),
  reqVersion: PositiveInt,
  nodeId: Schema.NullOr(Id),
  summary: Schema.String,
  meta: Schema.optionalKey(Schema.Record(Schema.String, Schema.Json)),
});
export type TeamTimelineEvent = typeof TeamTimelineEvent.Type;

export const TeamRunHistory = Schema.Struct({
  teamId: Id,
  parentThreadId: ThreadId,
  attempts: Schema.Array(TeamAttemptRecord),
  events: Schema.Array(TeamTimelineEvent),
});
export type TeamRunHistory = typeof TeamRunHistory.Type;

export const TeamIntegrationState = Schema.Struct({
  publishOutcome: Schema.optionalKey(TeamPublishOutcome),
  worktreePath: Schema.String,
  ref: Id,
  baseHeadSha: Id,
  integratedSha: Schema.NullOr(Id),
  conflictedFiles: Schema.Array(Schema.String),
  ...PublishFields,
  patchArtifactId: Schema.NullOr(Id),
});
export type TeamIntegrationState = typeof TeamIntegrationState.Type;

export interface BuildRun {
  readonly teamId: string;
  readonly parentThreadId: ThreadId;
  readonly projectId: ProjectId;
  readonly status: TeamRunStatus;
  readonly reqVersion: number;
  readonly createdAt: string;
  readonly completedAt: string | null;
  readonly pendingActions: readonly TeamPendingAction[];
  readonly nodeStates: Readonly<Record<string, TeamNodeState>>;
  readonly integration: TeamIntegrationState | null;
  readonly publishOutcome?: TeamPublishOutcome;
}
export const TeamArtifactKind = Schema.Literals(["gates", "patches", "reports", "conflicts"]);
export type TeamArtifactKind = typeof TeamArtifactKind.Type;

export const TeamReadArtifactInput = Schema.Struct({
  teamId: Id,
  artifactId: Id,
  byteOffset: Schema.optionalKey(NonNegativeInt),
  byteLimit: Schema.optionalKey(PositiveInt),
});
export type TeamReadArtifactInput = typeof TeamReadArtifactInput.Type;
export const TeamReadArtifactResult = Schema.Struct({
  teamId: Id,
  artifactId: Id,
  kind: TeamArtifactKind,
  text: Schema.String,
  byteOffset: NonNegativeInt,
  nextByteOffset: NonNegativeInt,
  totalBytes: NonNegativeInt,
  eof: Schema.Boolean,
});
export type TeamReadArtifactResult = typeof TeamReadArtifactResult.Type;
