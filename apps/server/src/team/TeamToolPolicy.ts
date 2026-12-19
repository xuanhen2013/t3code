import { OrchestratorMcpDelegateTaskInput } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { CapabilityProfile, ThreadId, OrchestrationV2ThreadShell } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as WorkbenchStore from "../workbench/WorkbenchStore.ts";

import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as TeamStore from "./TeamStore.ts";
import { terminal } from "./TeamRecovery.ts";

const decodeTarget = Schema.decodeUnknownOption(OrchestratorMcpDelegateTaskInput.fields.target);
const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const reads = new Set([
  "tool_search",
  "orchestrator_capabilities",
  "t3_team_read",
  "t3_thread_read",
  "t3_thread_list",
  "t3_thread_search",
  "t3_thread_wait",
  "t3_project_read",
  "t3_project_list",
  "t3_worktree_status",
  "t3_worktree_list",
  "t3_submit_output",
  "t3_background_wait",
  "pull_request_read",
  "pull_request_list",
  "read_pull_request_guide",
  "list_issues",
  "read_issue",
  "ci_logs",
]);
export function teamToolAllowed(
  tools: CapabilityProfile["tools"],
  name: string,
  payload: unknown,
): boolean {
  if (name === "tool_call") {
    if (!isRecord(payload) || typeof payload.name !== "string") return false;
    const inner = payload.name.trim();
    return inner !== "tool_call" && teamToolAllowed(tools, inner, payload.arguments);
  }
  if (/^(?:t3_)?(?:preview|browser)_/.test(name)) return tools.browser;
  if (/^(?:t3_)?device_/.test(name)) return tools.device;
  if (name === "delegate_task" || name === "task_cancel" || name === "task_status") {
    if (!tools.delegate) return false;
    if (
      isRecord(payload) &&
      payload.runtimeMode !== undefined &&
      payload.runtimeMode !== "inherit" &&
      payload.runtimeMode !== "approval-required"
    )
      return false;
    if (isRecord(payload) && payload.target !== undefined) {
      const target = decodeTarget(payload.target);
      if (
        target._tag === "None" ||
        target.value?.environmentId !== undefined ||
        target.value?.projectId !== undefined ||
        target.value?.options !== undefined
      )
        return false;
    }
    return true;
  }
  return reads.has(name);
}

export function workbenchToolAllowed(
  grant: readonly string[],
  name: string,
  payload: unknown,
): boolean {
  if (name !== "tool_call") return grant.includes(name);
  if (!isRecord(payload) || typeof payload.name !== "string") return false;
  const inner = payload.name.trim();
  return inner !== "tool_call" && grant.includes(inner);
}
export const make = Effect.gen(function* () {
  const workbench = Option.getOrUndefined(
    yield* Effect.serviceOption(WorkbenchStore.WorkbenchStore),
  );
  const store = yield* TeamStore.TeamStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const allowed = Effect.fn("TeamToolPolicy.allowed")(function* (
    threadId: ThreadId,
    name: string,
    payload: unknown,
  ) {
    let current: ThreadId | null = threadId;
    const visited = new Set<ThreadId>();
    while (current !== null) {
      if (visited.has(current)) return false;
      visited.add(current);
      const shell: OrchestrationV2ThreadShell | null = yield* threads.getThreadShell(current);
      if (!shell) return false;
      if (shell.lineage.workbenchWorker) {
        if (!workbench || current !== threadId) return false;
        const active = yield* workbench.grant(current);
        return (
          !!active &&
          shell.lineage.parentThreadId === active.wave.parentThreadId &&
          workbenchToolAllowed(active.context.grant.tools, name, payload)
        );
      }
      if (shell.lineage.teamWorker) {
        const parent = shell.lineage.parentThreadId;
        if (!parent) return false;
        const teamId = yield* store.activeTeamId(parent);
        if (!teamId) return false;
        const run = yield* store.readRunDetail({ teamId, threadId: parent });
        const worker = (yield* store.readContext(teamId))?.workers[current];
        return (
          !!worker &&
          !!run &&
          !terminal(run.status) &&
          run.nodeStates[worker.nodeId]?.childThreadId === current &&
          run.nodeStates[worker.nodeId]?.status === "running" &&
          teamToolAllowed(worker.profile.tools, name, payload)
        );
      }
      if (shell.lineage.relationshipToParent !== "subagent") return true;
      current = shell.lineage.parentThreadId;
    }
    return true;
  });
  return (threadId: ThreadId, name: string, payload: unknown) =>
    allowed(threadId, name, isRecord(payload) ? payload.arguments : undefined);
});
