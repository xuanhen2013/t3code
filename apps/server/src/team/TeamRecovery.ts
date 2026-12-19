import {
  CapabilityProfile,
  ModelSelection,
  ProviderInteractionMode,
  RunId,
  RuntimeMode,
  TeamStartInput,
  ThreadId,
  type TeamSnapshot,
  type TeamRunStatus,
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
  profile: CapabilityProfile,
  fallback: Schema.Number,
  isolated: Schema.Boolean,
  resolver: Schema.Boolean,
  bases: Schema.Array(Schema.String),
});
export type Worker = typeof Worker.Type;

export const TeamContext = Schema.Struct({
  root: Schema.String,
  checkouts: Schema.Array(Checkout),
  grants: TeamStartInput.fields.grants,
  workers: Schema.Record(Schema.String, Worker),
  conflict: Schema.NullOr(
    Schema.Struct({ nodeId: Schema.String, sha: Schema.String, index: Schema.Number }),
  ),
  resolverAttempts: Schema.Number,
  finishRequested: Schema.Boolean,
  pendingChanges: Schema.optionalKey(Schema.Array(Schema.String)),
  pendingChangeTurn: Schema.optionalKey(
    Schema.NullOr(Schema.Struct({ runId: RunId, count: Schema.Number })),
  ),
  milestones: Schema.Array(Schema.String),
  verifiedAfterConflict: Schema.optionalKey(Schema.Boolean),
  approvedScripts: Schema.Record(Schema.String, Schema.String),
  scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  changes: Schema.Array(
    Schema.Struct({ reqVersion: Schema.Number, changedKeys: Schema.Array(Schema.String) }),
  ),
});
export type TeamContext = typeof TeamContext.Type;

export function acknowledgeChanges(ctx: TeamContext, runId: RunId | null) {
  const turn = ctx.pendingChangeTurn;
  if (!turn || turn.runId !== runId) return ctx;
  return {
    ...ctx,
    pendingChanges: (ctx.pendingChanges ?? []).slice(turn.count),
    pendingChangeTurn: null,
  };
}

export const terminal = (status: TeamRunStatus) =>
  status === "completed" || status === "cancelled" || status === "failed";

export function recoveryAction(run: TeamSnapshot, kind: string, nodeId?: string, attempt?: number) {
  if (kind === "archive") return "archive";
  if (terminal(run.status)) return "discard";
  const state = nodeId === undefined ? undefined : run.nodeStates[nodeId];
  if (nodeId !== undefined && (!state || state.attempt !== attempt || state.status !== "running"))
    return "discard";
  if (kind === "gate" && state?.gate) return "check-gate";
  if (kind === "worker") return "reconcile-worker";
  return "replay";
}
