import {
  CommandId,
  MessageId,
  RuntimeRequestId,
  WorkbenchRpcError,
  TeamWorkerOutput,
  ThreadId,
  type TeamDagNode,
  type BuildRun,
  type TeamPendingWorkerRequest,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type { Worker } from "./WorkerContext.ts";

const decodeOutput = Schema.decodeUnknownEffect(TeamWorkerOutput);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const document = Schema.toJsonSchemaDocument(TeamWorkerOutput, { onExcessProperty: "error" });
const outputSchema = { ...document.schema, $defs: document.definitions } as Record<
  string,
  Schema.Json
>;
export const workerId = (teamId: string, nodeId: string, attempt: number) =>
  ThreadId.make(`team/${teamId}/${nodeId}/${attempt}/thread`);
const ids = (key: string) => ({ commandId: CommandId.make(key), messageId: MessageId.make(key) });
const provenance = { createdBy: "system", creationSource: "server", attachments: [] } as const;

export const make = Effect.gen(function* () {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const launches = yield* ThreadLaunch.ThreadLaunchService;
  const launch = Effect.fn("TeamAgentRunner.launch")(function* (
    run: BuildRun,
    node: Extract<TeamDagNode, { kind: "agent" }>,
    worker: Worker,
  ) {
    const { threadId, profile } = worker;
    const { commandId, messageId } = ids(threadId + "/launch");
    const shell = yield* threads.getThreadShell(threadId);
    if (shell) {
      if (
        !shell.lineage.workbenchWorker ||
        shell.lineage.parentThreadId !== run.parentThreadId ||
        shell.projectId !== run.projectId ||
        shell.worktreePath !== worker.cwd
      )
        return yield* new WorkbenchRpcError({
          code: "invalid_state",
          message: "Team worker identity mismatch.",
        });
      const existing = yield* threads.getThreadRecords(threadId, ["runs"]);
      const turn = existing.runs.find((row) => row.userMessageId === messageId);
      if (turn) return turn.id;
    }
    const text = [
      node.task,
      profile.instructions,
      profile.writePolicy === "reject-changes" ? "Do not edit files." : undefined,
      profile.allowedPaths.length
        ? "Allowed paths: " + (yield* encodeJson(profile.allowedPaths))
        : undefined,
      node.allowedPathsOverride?.length
        ? "Further restrict edits to " + (yield* encodeJson(node.allowedPathsOverride))
        : undefined,
      "Stay in this checkout. Submit TeamWorkerOutput with t3_submit_output for the latest requirement version.",
    ]
      .filter(Boolean)
      .join("\n\n");
    const launched = yield* launches
      .launch({
        commandId,
        threadId,
        projectId: run.projectId,
        title: node.title,
        titleRenamed: true,
        modelSelection: worker.model,
        runtimeMode: worker.runtimeMode,
        interactionMode: worker.interactionMode,
        workspaceStrategy: { type: "existing_worktree", worktreePath: worker.cwd },
        initialMessage: { messageId, text, attachments: [], outputSchema },
        createdBy: "system",
        creationSource: "server",
        workbenchCoordinatorId: run.parentThreadId,
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: worker.runtimeMode,
          interactionMode: worker.interactionMode,
        }),
      );
    const turn = launched.projection.runs.find((row) => row.userMessageId === messageId);
    if (!turn)
      return yield* new WorkbenchRpcError({
        code: "invalid_state",
        message: "Worker did not create a durable turn.",
      });
    return turn.id;
  });

  const send = Effect.fn("TeamAgentRunner.send")(function* (
    run: BuildRun,
    worker: Worker,
    mode: "steer" | "queue",
    text: string,
    key: string,
  ) {
    return yield* threads
      .sendToThread({
        ...ids(worker.threadId + "/" + key),
        ...provenance,
        threadId: worker.threadId,
        projectId: run.projectId,
        text,
        mode,
        ...(mode === "queue" ? { outputSchema } : {}),
      })
      .pipe(
        Effect.provideService(DispatchModeLimit, {
          runtimeMode: worker.runtimeMode,
          interactionMode: worker.interactionMode,
        }),
      );
  });
  const requests = Effect.fn("TeamAgentRunner.requests")(function* (workers: readonly Worker[]) {
    const pending = new Map<string, TeamPendingWorkerRequest>();
    for (const { threadId: childThreadId } of workers) {
      const projection = yield* threads.getThreadRecords(
        childThreadId,
        ["runtimeRequests", "turnItems"],
        { turnItemTypes: ["secret_request", "link_request"] },
      );
      for (const request of projection.runtimeRequests) {
        if (request.status !== "pending") continue;
        pending.set(childThreadId + "/" + request.id, {
          childThreadId,
          requestId: request.id,
          kind: request.kind,
          createdAt: DateTime.formatIso(request.createdAt),
          blocking: request.responseCapability.type !== "message",
        });
      }
      for (const item of projection.turnItems) {
        if (
          (item.type === "secret_request" && item.secretStatus === "pending") ||
          (item.type === "link_request" && item.linkStatus === "pending")
        )
          pending.set(childThreadId + "/" + item.id, {
            childThreadId,
            requestId: RuntimeRequestId.make(item.id),
            kind: "user_input",
            userOnly: true,
            blocking: true,
            createdAt: DateTime.formatIso(item.startedAt ?? item.updatedAt),
          });
      }
    }
    return [...pending.values()];
  });

  const result = Effect.fn("TeamAgentRunner.result")(function* (run: BuildRun, worker: Worker) {
    if (!worker.runId) return;
    const input = {
      threadId: worker.threadId,
      projectId: run.projectId,
      runId: worker.runId,
      untilDelegatedWorkSettled: true,
      timeoutMs: 5,
    };
    const waited = yield* threads.waitForThread({ ...input, untilOutput: true });
    const turn = waited.run;
    if (!turn) return;
    if (waited.timedOut) {
      if (turn.status === "completed" && !turn.output) {
        const settled = yield* threads.waitForThread(input);
        if (!settled.timedOut) {
          const key = "output-reminder";
          if (!(yield* threads.hasReceipt(CommandId.make(worker.threadId + "/" + key)))) {
            yield* send(
              run,
              worker,
              "queue",
              "Your structured result is still missing. Use t3_submit_output now.",
              key,
            );
          } else if (!(yield* threads.getThreadShell(worker.threadId))?.activityRunStatus) {
            const latest = yield* threads.waitForThread({
              threadId: worker.threadId,
              projectId: run.projectId,
              timeoutMs: 5,
              untilDelegatedWorkSettled: true,
            });
            if (!latest.timedOut && latest.run?.output)
              return yield* decodeOutput(latest.run.output.value);
            if (!latest.timedOut) return null;
          }
        }
      }
      return;
    }
    if (turn.status === "failed") return null;
    if (turn.status !== "completed")
      return {
        status: "blocked" as const,
        basedOnReqVersion: run.reqVersion,
        summary: "The worker turn was stopped before it could submit its result.",
      };
    const output = turn.output ?? waited.resultRun?.output;
    return output ? yield* decodeOutput(output.value) : null;
  });
  const archive = Effect.fn("TeamAgentRunner.archive")(function* (run: BuildRun, worker: Worker) {
    const { threadId } = worker;
    const shell = yield* threads.getThreadShell(threadId);
    if (!shell || shell.archivedAt !== null) return true;
    if (!shell.lineage.workbenchWorker || shell.lineage.parentThreadId !== run.parentThreadId)
      return false;
    if (shell.activityRunStatus != null) {
      if (
        run.status === "cancelled" ||
        run.status === "failed" ||
        run.nodeStates[worker.nodeId]?.status === "cancelled"
      ) {
        yield* threads.dispatch({
          type: "thread.stop",
          threadId,
          commandId: CommandId.make(threadId + "/stop"),
          stopDelegatedTasks: true,
        });
      }
      return false;
    }
    yield* threads.dispatch({
      type: "thread.archive",
      threadId,
      commandId: CommandId.make(threadId + "/archive"),
    });
    return true;
  });
  return { launch, send, result, requests, archive };
});
