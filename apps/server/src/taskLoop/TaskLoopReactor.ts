import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2Run,
  OrchestrationV2RuntimeRequest,
} from "@t3tools/contracts/orchestrationV2";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import { forkParked } from "../serverActivation.ts";
import * as TaskLoopAgents from "./TaskLoopAgents.ts";
import * as TaskLoopService from "./TaskLoopService.ts";
import * as TaskLoopStore from "./TaskLoopStore.ts";
import { hasChildWork } from "./TaskLoopSubtasks.ts";
import { closeReviewPanel } from "./TaskLoopReview.ts";
import { transition } from "./TaskLoopState.ts";

function terminal(run: TaskLoopRun, status: OrchestrationV2Run["status"]) {
  if (
    status === "queued" ||
    status === "preparing" ||
    status === "starting" ||
    status === "running" ||
    status === "waiting"
  )
    return null;
  if (run.statusReason.code === "cancel_requested")
    return transition(run, "cancelled", "user_cancelled");
  if (run.statusReason.code === "pause_requested") return transition(run, "paused", "user_paused");
  switch (status) {
    case "completed":
      return transition(run, "completed", "development_completed");
    case "failed":
      return transition(run, "failed", "execution_failed");
    case "interrupted":
      return transition(run, "paused", "execution_interrupted");
    case "rolled_back":
    case "cancelled":
      return transition(run, "cancelled", "execution_cancelled");
  }
}

export const onRuntimeRequestUpdated = Effect.fn("TaskLoopReactor.onRuntimeRequestUpdated")(
  function* (threadId: ThreadId, request: OrchestrationV2RuntimeRequest) {
    if (request.status !== "pending") return;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const shell = yield* threads.getThreadShell(threadId).pipe(Effect.retry({ times: 2 }));
    if (shell) yield* TaskLoopAgents.declineReviewRequest(threads, shell, request);
  },
  Effect.catch(() => Effect.logWarning("Could not check task loop reviewer request")),
);

export const onRunUpdated = Effect.fn("TaskLoopReactor.onRunUpdated")(
  function* (event: OrchestrationV2Run) {
    const store = yield* TaskLoopStore.TaskLoopStore;
    if (!store.isProtected(event.threadId)) return;
    const run = yield* store.getByExecution(event.threadId);
    if (!run || run.phase !== "developing") return;
    if (hasChildWork(run)) {
      const service = yield* TaskLoopService.TaskLoopService;
      return yield* service.synchronizeSubtasks(run, event);
    }
    if (run.messageId !== event.userMessageId) return;
    const next = terminal(run, event.status);
    if (
      next &&
      event.status === "completed" &&
      !["cancel_requested", "pause_requested"].includes(run.statusReason.code)
    ) {
      const service = yield* TaskLoopService.TaskLoopService;
      yield* service.advanceAfterDevelopment(run);
      return;
    }
    if (next)
      yield* store.save(yield* next, run.revision, {
        rememberRecipe: !run.reviewOrigin && run.statusReason.code === "dispatch_pending",
      });
  },
  Effect.retry({ times: 3, while: (error) => error.code === "revision_conflict" }),
);

const reconcile = Effect.fn("TaskLoopReactor.reconcile")(function* (run: TaskLoopRun) {
  const agents = yield* TaskLoopAgents.TaskLoopAgents;
  const store = yield* TaskLoopStore.TaskLoopStore;
  if (run.phase === "challenging" || run.phase === "reviewing") {
    yield* agents.recoverReviewers(run);
    run = { ...run, reviewPanel: closeReviewPanel(run) };
    if (run.phase === "challenging") {
      yield* store.save(yield* transition(run, "paused", "restart_interrupted"), run.revision);
      return;
    }
  }
  if (run.phase === "checking" || run.phase === "reviewing" || run.phase === "delivering") {
    const manifest = yield* store.manifest(run.id);
    if (manifest && run.phase === "delivering" && run.latestSnapshot) {
      const verify = run.deliveryReceipt
        ? agents.pipeline.verifyReceipt
        : agents.pipeline.recoverReceipt;
      const receipt = yield* verify(manifest, run).pipe(Effect.orElseSucceed(() => null));
      if (receipt) {
        const pending = receipt.target === "gitee_push" && !receipt.pushedRemote;
        const next = yield* transition(
          { ...run, deliveryReceipt: receipt },
          pending ? "awaiting_decision" : "completed",
          pending
            ? "push_failed"
            : receipt.target === "gitee_push"
              ? "delivered_gitee"
              : receipt.target === "pull_request"
                ? "ready_for_pr"
                : "delivered_local",
        );
        yield* store.save(next, run.revision);
        return;
      }
    }
    const consistent =
      !manifest ||
      !run.latestSnapshot ||
      (yield* agents.pipeline.snapshots.verify(manifest, run).pipe(Effect.isSuccess));
    const next = yield* transition(
      run,
      "paused",
      consistent ? "restart_interrupted" : "workspace_changed",
    );
    yield* store.save(next, run.revision);
    return;
  }
  if (run.phase === "developing" && hasChildWork(run)) {
    const service = yield* TaskLoopService.TaskLoopService;
    return yield* service.synchronizeSubtasks(run);
  }
  const accepted = run.commandId !== null && (yield* agents.hasAcceptedReceipt(run.commandId));
  const actual = yield* agents.execution(run);
  if (!actual) {
    // No blind replay: even an absent receipt can mean a restored or pruned event database.
    yield* store.save(
      yield* transition(run, "paused", accepted ? "dispatch_failed" : "restart_interrupted"),
      run.revision,
    );
    return;
  }
  const next = terminal(run, actual.status);
  if (next) {
    if (
      actual.status === "completed" &&
      !["cancel_requested", "pause_requested"].includes(run.statusReason.code)
    ) {
      const manifest = yield* store.manifest(run.id);
      const candidate = manifest
        ? yield* agents.pipeline.snapshots
            .capture(manifest, run)
            .pipe(Effect.orElseSucceed(() => null))
        : null;
      if (
        run.reviewOrigin ||
        !candidate ||
        candidate.snapshot.truncated ||
        candidate.snapshot.changedPaths.length
      ) {
        yield* store.save(yield* transition(run, "paused", "restart_interrupted"), run.revision);
        return;
      }
    }
    yield* store.save(yield* next, run.revision, {
      rememberRecipe: !run.reviewOrigin && run.statusReason.code === "dispatch_pending",
    });
  } else if (run.statusReason.code === "dispatch_pending") {
    yield* store.save(yield* transition(run, "developing", "running"), run.revision, {
      rememberRecipe: !run.reviewOrigin,
    });
  } else if (
    run.statusReason.code === "cancel_requested" ||
    run.statusReason.code === "pause_requested"
  ) {
    const stopped = yield* agents.interrupt(run, actual);
    if (stopped.type === "already_terminal") yield* onRunUpdated(stopped.run);
  }
});

const recoverRuns = Effect.fn("TaskLoopReactor.recoverRuns")(function* (
  runs: readonly TaskLoopRun[],
) {
  for (const run of runs) {
    yield* reconcile(run).pipe(
      Effect.catch((error) => Effect.logWarning("Task loop recovery failed", { code: error.code })),
    );
  }
});

export const recover = Effect.gen(function* () {
  const store = yield* TaskLoopStore.TaskLoopStore;
  yield* recoverRuns(yield* store.recoveryCandidates);
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const scope = yield* Effect.scope;
    const store = yield* TaskLoopStore.TaskLoopStore;
    yield* forkParked(
      orchestrator.streamReactorEvents("lifecycle").pipe(
        Stream.runForEach(
          Effect.fnUntraced(function* (event) {
            if (event.type === "runtime-request.updated" && event.payload.status === "pending")
              yield* onRuntimeRequestUpdated(event.threadId, event.payload).pipe(
                Effect.forkIn(scope),
              );
            else if (event.type === "run.updated" && store.isProtected(event.threadId))
              yield* onRunUpdated(event.payload).pipe(
                Effect.catch((error) =>
                  Effect.logWarning("Task loop update failed", { code: error.code }),
                ),
                Effect.forkIn(scope),
              );
          }),
        ),
        Effect.catch(() => Effect.logWarning("Task loop event stream stopped")),
      ),
    );
    // Capture before activation: an RPC accepted after startup must never look like a crashed job.
    const candidates = yield* store.recoveryCandidates;
    if (candidates.length) yield* forkParked(recoverRuns(candidates));
  }),
);
