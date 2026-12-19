import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { CapabilityId } from "./capabilityProfiles.ts";
import { ModelSelection } from "./modelSelection.ts";
import { OrchestrationV2PendingRuntimeRequestSummary } from "./orchestrationV2.ts";

const Id = TrimmedNonEmptyString;
const Ids = Schema.Array(Id);
const Entries = Schema.Record(Schema.String, Schema.String);

export const TaskLedger = Schema.Struct({
  reqVersion: PositiveInt,
  goal: TrimmedNonEmptyString,
  constraints: Entries,
  contracts: Entries,
  facts: Entries,
  stepArtifacts: Schema.Record(Schema.String, Ids),
  amendments: Schema.Array(
    Schema.Struct({ reqVersion: PositiveInt, summary: Schema.String, updatedAt: IsoDateTime }),
  ),
});
export type TaskLedger = typeof TaskLedger.Type;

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

export const TeamDagPhase = Schema.Struct({
  id: Id,
  title: TrimmedNonEmptyString,
  nodes: Schema.Array(TeamDagNode),
});
export type TeamDagPhase = typeof TeamDagPhase.Type;

export const TeamDag = Schema.Struct({ phases: Schema.Array(TeamDagPhase) });
export type TeamDag = typeof TeamDag.Type;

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

const AnchorFields = {
  afterTurnItemId: Schema.NullOr(TurnItemId),
  anchorRunId: Schema.NullOr(RunId),
  createdAt: IsoDateTime,
};
const Counters = { reqVersion: PositiveInt, revision: NonNegativeInt, seq: NonNegativeInt };
const RunFields = {
  ...AnchorFields,
  ...Counters,
  teamId: Id,
  parentThreadId: ThreadId,
  projectId: ProjectId,
  status: TeamRunStatus,
  publishOutcome: Schema.optionalKey(TeamPublishOutcome),
  completedAt: Schema.NullOr(IsoDateTime),
};
export const TeamRunSummary = Schema.Struct({ ...RunFields, goal: Schema.String });
export type TeamRunSummary = typeof TeamRunSummary.Type;

export const TeamSnapshot = Schema.Struct({
  ...RunFields,
  ledger: TaskLedger,
  dag: TeamDag,
  nodeStates: Schema.Record(Id, TeamNodeState),
  pendingWorkerRequests: Schema.Array(TeamPendingWorkerRequest),
  pendingActions: Schema.Array(TeamPendingAction),
  integration: Schema.NullOr(TeamIntegrationState),
});
export type TeamSnapshot = typeof TeamSnapshot.Type;

const ProposalFields = {
  ...AnchorFields,
  proposalId: Id,
  status: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  teamId: Schema.optionalKey(Id),
};
export const TeamProposal = Schema.Struct({
  ...ProposalFields,
  parentThreadId: ThreadId,
  goal: TrimmedNonEmptyString,
  reason: Schema.String,
  suggestedCapabilities: Schema.Array(CapabilityId),
  estimatedPhases: NonNegativeInt,
});
export type TeamProposal = typeof TeamProposal.Type;

export const TeamThreadAnchor = Schema.Struct({
  parentThreadId: ThreadId,
  activeTeamId: Schema.NullOr(Id),
  hasPendingProposal: Schema.Boolean,
  proposalAnchors: Schema.Array(Schema.Struct(ProposalFields)),
  summaryAnchors: Schema.Array(
    Schema.Struct({ ...AnchorFields, teamId: Id, status: TeamRunStatus }),
  ),
});
export type TeamThreadAnchor = typeof TeamThreadAnchor.Type;

export const TeamThreadState = Schema.Struct({
  activeRun: Schema.optionalKey(TeamSnapshot),
  proposals: Schema.Array(TeamProposal),
  archivedRuns: Schema.Array(TeamRunSummary),
});
export type TeamThreadState = typeof TeamThreadState.Type;

// Only changed fields travel on the live stream. A node entry replaces that node, null removes it.
export const TeamRunChanges = Schema.Struct({
  status: Schema.optionalKey(TeamRunStatus),
  publishOutcome: RunFields.publishOutcome,
  ledger: Schema.optionalKey(TaskLedger),
  dag: Schema.optionalKey(TeamDag),
  nodeStates: Schema.optionalKey(Schema.Record(Id, Schema.NullOr(TeamNodeState))),
  pendingWorkerRequests: Schema.optionalKey(TeamSnapshot.fields.pendingWorkerRequests),
  pendingActions: Schema.optionalKey(TeamSnapshot.fields.pendingActions),
  integration: Schema.optionalKey(TeamSnapshot.fields.integration),
  completedAt: Schema.optionalKey(RunFields.completedAt),
});
export type TeamRunChanges = typeof TeamRunChanges.Type;

const EventFields = { parentThreadId: ThreadId, seq: NonNegativeInt };
export const TeamEvent = Schema.Union([
  Schema.Struct({ ...EventFields, type: Schema.Literal("proposal"), proposal: TeamProposal }),
  Schema.Struct({ ...EventFields, type: Schema.Literal("started"), snapshot: TeamSnapshot }),
  Schema.Struct({
    ...EventFields,
    ...Counters,
    type: Schema.Literal("changed"),
    teamId: Id,
    status: TeamRunStatus,
    changes: TeamRunChanges,
  }),
]);
export type TeamEvent = typeof TeamEvent.Type;

export const TeamFrame = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), seq: NonNegativeInt, state: TeamThreadState }),
  Schema.Struct({ type: Schema.Literal("delta"), event: TeamEvent }),
  Schema.Struct({ type: Schema.Literal("reset"), seq: NonNegativeInt, state: TeamThreadState }),
  Schema.Struct({ type: Schema.Literal("index"), anchors: Schema.Array(TeamThreadAnchor) }),
]);
export type TeamFrame = typeof TeamFrame.Type;
