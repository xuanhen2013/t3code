import {
  WorkerProfile,
  ModelSelection,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const Checkout = Schema.Struct({
  canonicalRepoRoot: Schema.String,
  parentCheckoutPath: Schema.String,
  branch: Schema.String,
  baseHeadSha: Schema.String,
});

export const Worker = Schema.Struct({
  nodeId: Schema.String,
  attempt: Schema.Number,
  threadId: ThreadId,
  runId: Schema.NullOr(RunId),
  cwd: Schema.String,
  baseHeadSha: Schema.String,
  model: ModelSelection,
  runtimeMode: RuntimeMode,
  interactionMode: ProviderInteractionMode,
  profile: WorkerProfile,
  fallback: Schema.Number,
  isolated: Schema.Boolean,
  resolver: Schema.Boolean,
  bases: Schema.Array(Schema.String),
});
export type Worker = typeof Worker.Type;

export const TeamContext = Schema.Struct({
  root: Schema.String,
  checkouts: Schema.Array(Checkout),
  workers: Schema.Record(Schema.String, Worker),
  conflict: Schema.NullOr(
    Schema.Struct({ nodeId: Schema.String, sha: Schema.String, index: Schema.Number }),
  ),
});
export type TeamContext = typeof TeamContext.Type;
