import {
  CapabilityId,
  NonNegativeInt,
  OrchestratorMcpFailure,
  TeamCommandResult,
  TeamProposal,
  TrimmedNonEmptyString,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as TeamService from "../../../team/TeamService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const common = {
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    TeamService.TeamService,
    ThreadManagement.ThreadManagementService,
  ],
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
};
const propose = Tool.make("t3_team_propose", {
  ...common,
  description: "Propose a team here. Only the user can accept.",
  parameters: Schema.Struct({
    goal: TrimmedNonEmptyString,
    reason: Schema.String,
    suggestedCapabilities: Schema.Array(CapabilityId),
    estimatedPhases: NonNegativeInt,
    clientRequestId: TrimmedNonEmptyString,
  }),
  success: TeamProposal,
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const read = Tool.make("t3_team_read", {
  ...common,
  description: "Read team capabilities, revision, ledger, DAG, status and refs.",
  success: Schema.Json,
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

const apply = Tool.make("t3_team_apply", {
  ...common,
  description: "Coordinator only. Submit JSON plans or control the run. Reuse request ID on retry.",
  parameters: Schema.Struct({
    operation: Schema.Literals(["plan", "amend", "pause", "resume", "cancel", "finish"]),
    clientRequestId: TrimmedNonEmptyString,
    expectedRevision: NonNegativeInt,
    json: Schema.optional(Schema.String),
  }),
  success: TeamCommandResult,
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);

export const TeamToolkit = Toolkit.make(propose, read, apply);
