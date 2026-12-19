import * as Schema from "effect/Schema";

import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
  TurnItemId,
} from "./baseSchemas.ts";
import { TeamFrame, TeamProposal, TeamRunHistory, TeamRunStatus, TeamThreadState } from "./team.ts";

export const TEAM_WS_METHODS = {
  teamStart: "team.start",
  teamRespond: "team.respond",
  teamGet: "team.get",
  teamHistory: "team.history",
  teamCommand: "team.command",
  teamSubscribe: "team.subscribe",
  teamReadArtifact: "team.readArtifact",
} as const;

const Id = TrimmedNonEmptyString;
const RequestFields = { threadId: ThreadId, requestId: Id };
const ReceiptFields = { revision: NonNegativeInt, seq: NonNegativeInt };
const ActionKind = Schema.Literals(["gate_command", "publish_checkout"]);
const Grants = Schema.Array(Schema.Struct({ kind: ActionKind, digest: Id }));

export const TeamStartInput = Schema.Struct({
  ...RequestFields,
  goal: TrimmedNonEmptyString,
  afterTurnItemId: Schema.optionalKey(TurnItemId),
  anchorRunId: Schema.optionalKey(RunId),
  grants: Schema.optionalKey(Grants),
});
export type TeamStartInput = typeof TeamStartInput.Type;
export const TeamStartResult = Schema.Struct({ teamId: Id, ...ReceiptFields });
export type TeamStartResult = typeof TeamStartResult.Type;

export const TeamRespondInput = Schema.Struct({
  ...RequestFields,
  proposalId: Id,
  decision: Schema.Literals(["accept", "decline"]),
  grants: Schema.optionalKey(Grants),
});
export type TeamRespondInput = typeof TeamRespondInput.Type;
export const TeamRespondResult = Schema.Struct({
  teamId: Schema.optionalKey(Id),
  status: TeamProposal.fields.status,
});
export type TeamRespondResult = typeof TeamRespondResult.Type;

export const TeamGetInput = Schema.Struct({
  threadId: ThreadId,
  teamId: Schema.optionalKey(Id),
  before: Schema.optionalKey(IsoDateTime),
  limit: Schema.optionalKey(PositiveInt),
});
export type TeamGetInput = typeof TeamGetInput.Type;
export const TeamGetResult = TeamThreadState;
export type TeamGetResult = typeof TeamGetResult.Type;

export const TeamHistoryInput = Schema.Struct({ threadId: ThreadId, teamId: Id });
export type TeamHistoryInput = typeof TeamHistoryInput.Type;
export const TeamHistoryResult = TeamRunHistory;
export type TeamHistoryResult = typeof TeamHistoryResult.Type;

export const TeamCommand = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("change"),
    text: TrimmedNonEmptyString,
    intent: Schema.Literals(["auto", "question", "update"]),
  }),
  Schema.Struct({ type: Schema.Literal("pause") }),
  Schema.Struct({ type: Schema.Literal("resume") }),
  Schema.Struct({ type: Schema.Literal("cancel"), reason: Schema.optionalKey(Schema.String) }),
  Schema.Struct({
    type: Schema.Literal("retry"),
    target: Schema.Literals(["node", "gate"]),
    nodeId: Id,
  }),
  Schema.Struct({ type: Schema.Literal("retry"), target: Schema.Literal("publish") }),
  Schema.Struct({
    type: Schema.Literal("resolveConflict"),
    strategy: Schema.Literals(["coder", "manual"]),
  }),
  Schema.Struct({
    type: Schema.Literal("approveAction"),
    actionId: Id,
    kind: ActionKind,
    digest: Id,
  }),
  Schema.Struct({
    type: Schema.Literal("rejectAction"),
    actionId: Id,
    kind: ActionKind,
    reason: Schema.optionalKey(Schema.String),
  }),
  Schema.Struct({ type: Schema.Literal("skipPublish") }),
]);
export type TeamCommand = typeof TeamCommand.Type;

export const TeamCommandInput = Schema.Struct({
  ...RequestFields,
  teamId: Id,
  expectedRevision: NonNegativeInt,
  command: TeamCommand,
});
export type TeamCommandInput = typeof TeamCommandInput.Type;
export const TeamCommandResult = Schema.Struct({ ...ReceiptFields, status: TeamRunStatus });
export type TeamCommandResult = typeof TeamCommandResult.Type;

export const TeamSubscribeInput = Schema.Struct({
  threadId: Schema.optionalKey(ThreadId),
  teamId: Schema.optionalKey(Id),
  afterSeq: Schema.optionalKey(NonNegativeInt),
});
export type TeamSubscribeInput = typeof TeamSubscribeInput.Type;
export const TeamSubscribeResult = TeamFrame;
export type TeamSubscribeResult = typeof TeamSubscribeResult.Type;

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

export class TeamRpcError extends Schema.TaggedError<TeamRpcError>()("TeamRpcError", {
  code: Schema.Literals([
    "not_found",
    "invalid_request",
    "already_active",
    "revision_conflict",
    "invalid_state",
    "forbidden",
    "unavailable",
  ]),
  message: Schema.String,
  currentRevision: Schema.optionalKey(NonNegativeInt),
}) {}
