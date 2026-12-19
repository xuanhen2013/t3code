import { NonNegativeInt, OrchestratorMcpFailure, TrimmedNonEmptyString } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { McpSchema, Tool, Toolkit } from "effect/ai";
import * as ThreadManagement from "../../../orchestration-v2/ThreadManagementService.ts";
import * as Workbench from "../../../workbench/WorkbenchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";

const common = {
  dependencies: [
    McpInvocationContext.McpInvocationContext,
    Workbench.WorkbenchService,
    ThreadManagement.ThreadManagementService,
  ],
  failure: OrchestratorMcpFailure,
  failureMode: "return" as const,
  success: Schema.Json,
};
const read = Tool.make("t3_spec_read", {
  ...common,
  description: "Read this thread's spec, waves, or a paged result. Workers get frozen input.",
  parameters: Schema.Struct({
    artifactId: Schema.optional(TrimmedNonEmptyString),
    byteOffset: Schema.optional(NonNegativeInt),
  }),
})
  .annotate(Tool.Readonly, true)
  .annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const propose = Tool.make("t3_spec_propose", {
  ...common,
  description:
    "Propose {blockId,expectedBlockVersion (0 adds),value:{kind:goal|decision|slice|evidence,content},rationale?}. Locks need user approval.",
  parameters: Schema.Struct({
    requestId: TrimmedNonEmptyString,
    patch: Schema.Record(Schema.String, Schema.Unknown),
  }),
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
const wave = Tool.make("t3_wave", {
  ...common,
  description:
    "Inspect, start {requestId,kind:probe|council,intent,target?,overrides?} or control {requestId,waveId,expectedRevision,command:pause|resume|cancel|retry|next_round}.",
  parameters: Schema.Struct({
    request: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
  }),
}).annotate(McpSchema.EnabledWhen, McpInvocationContext.hiddenFromOutsideClients);
export const WorkbenchToolkit = Toolkit.make(read, propose, wave);
