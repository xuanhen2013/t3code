import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { TaskLoopEvent, TaskLoopRun, TaskLoopSnapshot } from "@t3tools/contracts/taskLoop";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { subscribe } from "../rpc/client.ts";
import { createEnvironmentRpcCommand, createEnvironmentSubscriptionAtomFamily } from "./runtime.ts";

const empty: TaskLoopSnapshot = { runs: [], projectRecipes: [] };

function apply(state: TaskLoopSnapshot, event: TaskLoopEvent): TaskLoopSnapshot {
  if (event.type === "snapshot") return event;
  const { run, projectRecipe } = event;
  const index = state.runs.findIndex((current) => current.id === run.id);
  if (index >= 0 && state.runs[index]!.revision >= run.revision) return state;
  const runs = [...state.runs];
  if (index === -1) runs.unshift(run);
  else runs[index] = run;
  return {
    runs,
    projectRecipes:
      projectRecipe === undefined
        ? state.projectRecipes
        : [
            projectRecipe,
            ...state.projectRecipes.filter(
              (recipe) => recipe.projectId !== projectRecipe.projectId,
            ),
          ],
  };
}

export function createTaskLoopAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, E>,
  configValueAtom: (environmentId: EnvironmentId) => Atom.Atom<ServerConfig | null>,
) {
  const taskLoopAvailableAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make(
      (get) => get(configValueAtom(environmentId))?.environment.capabilities.taskLoopV1 === true,
    ),
  );
  const feed = createEnvironmentSubscriptionAtomFamily(runtime, {
    label: "environment-data:task-loop",
    subscribe: () =>
      subscribe(WS_METHODS.taskLoopSubscribe, {}).pipe(
        Stream.mapAccum(
          () => empty,
          (state, event) => {
            const next = apply(state, event);
            return [next, [next]] as const;
          },
        ),
      ),
  });
  const snapshot = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      if (!get(taskLoopAvailableAtom(environmentId))) return empty;
      return Option.getOrElse(
        AsyncResult.value(get(feed({ environmentId, input: {} }))),
        () => empty,
      );
    }),
  );
  const taskLoopRunsAtom = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => get(snapshot(environmentId)).runs),
  );
  const index = Atom.family((environmentId: EnvironmentId) =>
    Atom.make((get) => {
      const byThread = new Map<ThreadId, TaskLoopRun>();
      const executionIds = new Set<ThreadId>();
      let attention = 0;
      const runs = get(taskLoopRunsAtom(environmentId));
      // Snapshots are newest first. A former execution thread can now own its own runs.
      for (const run of runs) {
        if (byThread.has(run.sourceThreadId)) continue;
        byThread.set(run.sourceThreadId, run);
        if (run.badge.needsAttention) attention++;
      }
      for (const run of runs) {
        if (!run.executionThreadId || byThread.has(run.executionThreadId)) continue;
        executionIds.add(run.executionThreadId);
        byThread.set(run.executionThreadId, run);
      }
      return { byThread, executionIds, attention };
    }),
  );
  const byEnvironment = Atom.family((environmentId: EnvironmentId) =>
    Atom.family((threadId: ThreadId) =>
      Atom.make((get) => get(index(environmentId)).byThread.get(threadId) ?? null),
    ),
  );
  return {
    taskLoopAvailableAtom,
    taskLoopRunsAtom,
    taskLoopProjectRecipesAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => get(snapshot(environmentId)).projectRecipes),
    ),
    taskLoopByThreadAtom: ({
      environmentId,
      threadId,
    }: {
      environmentId: EnvironmentId;
      threadId: ThreadId;
    }) => byEnvironment(environmentId)(threadId),
    taskLoopAttentionCountAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get) => get(index(environmentId)).attention),
    ),
    taskLoopExecutionThreadIdsAtom: Atom.family((environmentId: EnvironmentId) =>
      Atom.make((get): ReadonlySet<ThreadId> => get(index(environmentId)).executionIds),
    ),
    createTaskLoopSource: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:create-source",
      tag: ORCHESTRATION_V2_WS_METHODS.launchThread,
    }),
    challengeTaskLoop: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:challenge",
      tag: WS_METHODS.taskLoopChallenge,
    }),
    updateTaskLoopCard: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:update-card",
      tag: WS_METHODS.taskLoopUpdateCard,
    }),
    launchTaskLoop: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:launch",
      tag: WS_METHODS.taskLoopLaunch,
    }),
    setTaskLoopReviewMode: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:set-review-mode",
      tag: WS_METHODS.taskLoopSetReviewMode,
    }),
    resolveTaskLoopDecision: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:resolve-decision",
      tag: WS_METHODS.taskLoopResolveDecision,
    }),
    pauseTaskLoop: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:pause",
      tag: WS_METHODS.taskLoopPause,
    }),
    resumeTaskLoop: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:resume",
      tag: WS_METHODS.taskLoopResume,
    }),
    cancelTaskLoop: createEnvironmentRpcCommand(runtime, {
      label: "task-loop:cancel",
      tag: WS_METHODS.taskLoopCancel,
    }),
  };
}
