import { isRuntimeModeAbove, type OrchestrationV2ThreadShell } from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type { WorkbenchStore } from "./WorkbenchStore.ts";

export const workbenchReadOnlyTools: readonly string[] = [
  "tool_search",
  "t3_spec_read",
  "t3_submit_output",
];

type WorkerGrant = NonNullable<Effect.Success<ReturnType<WorkbenchStore["Service"]["grant"]>>>;
type Worker = Pick<
  OrchestrationV2ThreadShell,
  "id" | "lineage" | "modelSelection" | "providerInstanceId" | "runtimeMode" | "worktreePath"
>;

// A worker thread is never a reusable capability. Entry through the provider
// and entry through MCP must resolve the same active attempt and checkout.
export function matchesWorker(thread: Worker, grant: WorkerGrant) {
  const { wave, context, attempt } = grant;
  if (!thread.lineage.workbenchWorker || thread.lineage.parentThreadId !== wave.parentThreadId)
    return false;
  if (wave.kind !== "build" && wave.kind !== "arena") return true;
  if (
    !(wave.kind === "build" ? context.build : context.arena) ||
    !attempt?.model ||
    !attempt.worktreePath ||
    attempt.childThreadId !== thread.id ||
    attempt.worktreePath !== thread.worktreePath ||
    thread.worktreePath === context.cwd ||
    thread.providerInstanceId !== attempt.model.instanceId ||
    thread.modelSelection.instanceId !== attempt.model.instanceId ||
    thread.modelSelection.model !== attempt.model.model ||
    isRuntimeModeAbove(thread.runtimeMode, context.grant.runtimeMode)
  )
    return false;
  return attempt.readOnly === "isolated"
    ? context.grant.interactionMode !== "plan" &&
        (attempt.stage === "slice" || attempt.stage === "fix" || attempt.stage === "resolve")
    : attempt.stage === "audit" && thread.runtimeMode === "approval-required";
}
