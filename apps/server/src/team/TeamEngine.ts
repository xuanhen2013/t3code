import * as Equal from "effect/Equal";
import * as Cause from "effect/Cause";
import {
  TeamRpcError,
  ThreadId,
  type TeamDagNode,
  type TeamRunChanges,
  type TeamSnapshot,
  type TeamNodeState,
  type TeamStartInput,
  type TeamWorkerOutput,
} from "@t3tools/contracts";
import { computeImpactClosure, validateTeamDag } from "@t3tools/shared/teamGraph";
import { renderWorkerPromptSnapshot } from "@t3tools/shared/teamLedger";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Fiber from "effect/Fiber";
import * as TeamStore from "./TeamStore.ts";
import * as TeamAgentRunner from "./TeamAgentRunner.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import * as TeamCapabilityResolver from "./TeamCapabilityResolver.ts";
import * as TeamWorkspaces from "./TeamWorkspaces.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import {
  canRework,
  gateDigest,
  initialGateDigest,
  parseGateScript,
  runGate,
} from "./TeamGateRunner.ts";
import {
  completedAttempts,
  publishOutcome,
  nodesOf,
  pending,
  readyNodes,
  invalid,
  workerVersion,
  rework,
} from "./TeamDispatcher.ts";
import {
  acknowledgeChanges,
  recoveryAction,
  terminal,
  type TeamContext,
  type Worker,
} from "./TeamRecovery.ts";

type NodeAgent = Extract<TeamDagNode, { kind: "agent" }>;
type NodeGate = Extract<TeamDagNode, { kind: "gate" }>;
type Ref = { readonly threadId: ThreadId; readonly teamId: string };
type Intent = TeamStore.TeamEffect;
type Frame = { readonly run: TeamSnapshot; readonly ctx: TeamContext };
type Grants = NonNullable<TeamStartInput["grants"]>;
export const timestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));
export const wake = (effectId: string, text: string): Intent => ({
  kind: "wake",
  effectId,
  payload: { text },
});
const archive: Intent = { kind: "archive", effectId: "archive", payload: {} };
const intent = Schema.decodeUnknownEffect(
  Schema.Struct({
    nodeId: Schema.optionalKey(Schema.String),
    attempt: Schema.optionalKey(Schema.Number),
    threadId: Schema.optionalKey(ThreadId),
    text: Schema.optionalKey(Schema.String),
  }),
);
export const resolverNode: NodeAgent = {
  kind: "agent",
  id: "resolver",
  title: "Resolve integration conflicts",
  task: "Resolve only the existing integration conflicts. Stage resolutions, leave MERGE_HEAD intact, and do not commit or publish.",
  isolation: "worktree",
  capability: "coder",
  dependsOn: [],
};
const getNode = (run: TeamSnapshot, id: string) =>
  id === "resolver" ? resolverNode : nodesOf(run.dag).find((node) => node.id === id);
export const allDone = (run: TeamSnapshot) =>
  run.dag.phases.length > 0 &&
  nodesOf(run.dag).every(
    (node) => run.nodeStates[node.id]?.status === "succeeded" && !run.nodeStates[node.id]?.stale,
  );
const approved = (grants: Grants, kind: string, digest: string) =>
  grants.some((grant) => grant.kind === kind && grant.digest === digest);
const gateRequest = ({ run, ctx }: Frame, node: NodeGate) => {
  const scripts = ctx.scripts ?? ctx.approvedScripts;
  const script =
    node.gateId && Object.hasOwn(scripts, node.gateId) ? scripts[node.gateId] : undefined;
  const command = node.command ?? parseGateScript(script);
  if (!command) return;
  const dependency = node.dependsOn
    .map((id) => run.nodeStates[id]?.childThreadId)
    .find((id) => id != null);
  const cwd =
    command.cwd === "parent"
      ? ctx.root
      : command.cwd === "worktree"
        ? dependency
          ? ctx.workers[dependency]?.cwd
          : undefined
        : (run.integration?.worktreePath ?? ctx.root);
  if (!cwd) return;
  const sourceSha = run.integration?.repositories?.map((r) => r.integratedSha).join(",");
  const request = { teamId: run.teamId, nodeId: node.id, command, cwd, sourceSha };
  const digest = gateDigest(request);
  const initial = initialGateDigest({
    threadId: run.parentThreadId,
    parentPath: ctx.root,
    baseHeads: ctx.checkouts.map((checkout) => checkout.baseHeadSha),
    nodeId: node.id,
    command,
  });
  const grants: Grants =
    (script &&
      node.gateId &&
      Object.hasOwn(ctx.approvedScripts, node.gateId) &&
      ctx.approvedScripts[node.gateId] === script) ||
    approved(ctx.grants ?? [], "gate_command", initial)
      ? [{ kind: "gate_command", digest }]
      : (ctx.grants ?? []);
  return { request, digest, grants };
};

export const make = Effect.gen(function* () {
  const store = yield* TeamStore.TeamStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const agents = yield* TeamAgentRunner.make;
  const workspaces = yield* TeamWorkspaces.make;
  const capabilities = yield* TeamCapabilityResolver.make;
  const artifacts = yield* TeamArtifacts.TeamArtifacts;
  const scope = yield* Effect.scope;
  const changes = yield* PubSub.unbounded<ThreadId>();
  const notify = (threadId: ThreadId) => PubSub.publish(changes, threadId);
  const locks = new Map<ThreadId, Semaphore.Semaphore>();
  const lock = (id: ThreadId) => {
    let sem = locks.get(id);
    if (!sem) {
      sem = Semaphore.makeUnsafe(1);
      locks.set(id, sem);
    }
    return sem.withPermits(1);
  };
  const jobs = new Map<string, Fiber.Fiber<void>>();
  // A read-only side question must also be answerable during a long verification gate.
  const questions = new Map<string, Fiber.Fiber<void>>();
  const signals = new Map<string, Queue.Queue<void>>();
  const signal = (teamId: string) =>
    Effect.sync(() => {
      const queue = signals.get(teamId);
      if (queue) Queue.offerUnsafe(queue, undefined);
    });
  const load = Effect.fn("TeamEngine.load")(function* (ref: Ref) {
    const run = yield* store.readRunDetail(ref);
    if (!run)
      return yield* new TeamRpcError({
        code: "not_found",
        message: "Team not found in this thread.",
      });
    const ctx = yield* store.readContext(ref.teamId);
    if (!ctx)
      return yield* new TeamRpcError({
        code: "invalid_state",
        message: "Team runtime metadata is missing.",
      });
    return { run, ctx };
  });

  const commit = Effect.fn("TeamEngine.commit")(function* (
    frame: Frame,
    patch: TeamRunChanges,
    options: {
      readonly runtime?: TeamContext;
      readonly effects?: readonly Intent[];
      readonly complete?: string;
      readonly requestId?: string;
      readonly timeline?: readonly TeamStore.TimelineEntry[];
      readonly reason?: string;
    } = {},
  ) {
    const { run } = frame;
    const terminalStatus = patch.status !== undefined && terminal(patch.status);
    const requestId = options.requestId ?? `system/${run.teamId}/${run.seq + 1}`;
    const at = yield* timestamp;
    const integration = patch.integration === undefined ? run.integration : patch.integration;
    const outcome = publishOutcome(integration);
    const changes: TeamRunChanges = {
      ...patch,
      ...(terminalStatus ? { completedAt: at, pendingWorkerRequests: [], pendingActions: [] } : {}),
      ...(terminalStatus || patch.integration !== undefined ? { publishOutcome: outcome } : {}),
      ...(integration &&
      (patch.integration || (terminalStatus && integration.publishOutcome !== outcome))
        ? { integration: { ...integration, publishOutcome: outcome } }
        : {}),
    };
    const attempts = yield* Effect.forEach(
      completedAttempts(run, changes, at, options.reason),
      (record) =>
        Effect.gen(function* () {
          const worker = record.childThreadId && frame.ctx.workers[record.childThreadId];
          if (!worker || run.nodeStates[record.nodeId]?.status !== "running") return record;
          const diffStats = yield* workspaces.diffStats(run.teamId, frame.ctx, worker);
          return diffStats ? { ...record, diffStats } : record;
        }),
    );
    const result = yield* store.commit({
      threadId: run.parentThreadId,
      teamId: run.teamId,
      expectedRevision: run.revision,
      expectedSeq: run.seq,
      requestId,
      changes,
      attempts,
      ...(options.timeline ? { timeline: options.timeline } : {}),
      ...(options.runtime ? { runtime: options.runtime } : {}),
      effects: [...(options.effects ?? []), ...(terminalStatus ? [archive] : [])],
      ...(options.complete ? { completeEffectId: options.complete } : {}),
    });
    yield* notify(run.parentThreadId);
    if (terminalStatus) {
      for (const job of [jobs.get(run.teamId), questions.get(run.teamId)]) {
        if (job) yield* Fiber.interrupt(job).pipe(Effect.forkIn(scope));
      }
    }
    return result;
  });

  const workerIntent = Effect.fn("TeamEngine.workerIntent")(function* (
    frame: Frame,
    node: NodeAgent,
    fallback = 0,
  ) {
    const { run, ctx } = frame;
    const resolver = node.id === "resolver";
    if (resolver && (ctx.resolverAttempts >= 1 || !ctx.conflict || !run.integration))
      return yield* invalid("The resolver is unavailable.");
    const state = run.nodeStates[node.id] ?? pending(run.reqVersion);
    const attempt = state.attempt + 1;
    const parent = yield* threads.getThreadRecords(run.parentThreadId, []);
    const selection = yield* capabilities.resolve(
      parent,
      node,
      ctx.root,
      ctx.checkouts.length > 0,
      fallback,
    );
    if (
      resolver &&
      (selection.profile.writePolicy !== "allow" || selection.profile.allowedPaths.length)
    )
      return yield* invalid("The coder profile cannot resolve these files.");
    const bases = ctx.checkouts.map(
      (checkout, i) => run.integration?.repositories?.[i]?.integratedSha ?? checkout.baseHeadSha,
    );
    const threadId = TeamAgentRunner.workerId(run.teamId, node.id, attempt);
    const fresh = workspaces.workerPath(run.teamId, node.id, attempt);
    const cwd = resolver
      ? workspaces.part(ctx, run.integration!, ctx.conflict!.index).worktreePath
      : !ctx.checkouts.length
        ? ctx.root
        : selection.isolated
          ? fresh
          : yield* workspaces.sharedPath(ctx, bases, fresh);
    const worker: Worker = {
      ...selection,
      nodeId: node.id,
      attempt,
      threadId,
      runId: null,
      cwd,
      baseHeadSha: bases[0] ?? "",
      bases,
      resolver,
    };
    const next: TeamNodeState = {
      ...pending(run.reqVersion, state),
      status: "running",
      attempt,
      childThreadId: threadId,
      resolvedModel: selection.model,
      startedAt: yield* timestamp,
    };
    const effect: Intent = {
      effectId: threadId + "/launch",
      kind: "worker",
      payload: { nodeId: node.id, attempt, threadId },
    };
    return { worker, next, effect };
  });

  const startAgent = Effect.fn("TeamEngine.startAgent")(function* (
    frame: Frame,
    node: NodeAgent,
    fallback = 0,
    requestId?: string,
  ) {
    const { worker, next, effect } = yield* workerIntent(frame, node, fallback);
    const { ctx } = frame;
    return yield* commit(
      frame,
      { status: "running", nodeStates: { [node.id]: next } },
      {
        runtime: {
          ...ctx,
          workers: { ...ctx.workers, [worker.threadId]: worker },
          resolverAttempts: ctx.resolverAttempts + Number(worker.resolver),
        },
        effects: [effect],
        ...(requestId ? { requestId } : {}),
      },
    );
  });

  const resolve = Effect.fn("TeamEngine.resolve")(function* (frame: Frame, requestId?: string) {
    const { run, ctx } = frame;
    const conflict = ctx.conflict;
    if (!conflict) return yield* invalid("This team has no merge conflict.");
    const integration = yield* workspaces.resolve(run, ctx);
    const at = yield* timestamp;
    const states: Record<string, TeamNodeState | null> = { resolver: null };
    const state = run.nodeStates[conflict.nodeId]!;
    const settled =
      conflict.index + 1 >= ctx.checkouts.length &&
      !state.stale &&
      state.output?.status === "success";
    states[conflict.nodeId] = settled
      ? { ...state, status: "succeeded", completedAt: at }
      : { ...state, status: "running" };
    const ledger =
      settled && state.output
        ? {
            ...run.ledger,
            facts: { ...run.ledger.facts, ...state.output.facts },
            stepArtifacts: {
              ...run.ledger.stepArtifacts,
              [conflict.nodeId]: state.output.artifacts ?? [],
            },
          }
        : undefined;
    // Gates that observed an earlier integration prefix do not verify this
    // resolution. A subsequent integration gate must pass before publishing.
    return yield* commit(
      frame,
      {
        integration,
        status: "running",
        ...(ledger ? { ledger } : {}),
        nodeStates: states,
        pendingActions: [],
      },
      {
        runtime: { ...ctx, conflict: null, verifiedAfterConflict: false },
        timeline: [
          {
            kind: "merge_completed",
            at,
            reqVersion: run.reqVersion,
            nodeId: conflict.nodeId,
            summary: "Conflict resolved",
          },
        ],
        effects: ctx.pendingChanges?.length
          ? [
              wake(
                "post-conflict/" + run.seq,
                "Review the outstanding user changes and amend the resolved plan.",
              ),
            ]
          : [],
        ...(requestId ? { requestId } : {}),
      },
    );
  });

  const finishWorker = Effect.fn("TeamEngine.finishWorker")(function* (
    frame: Frame,
    worker: Worker,
    node: NodeAgent,
    output: TeamWorkerOutput | null,
    rebaseRequired = false,
  ) {
    const { run, ctx } = frame;
    const state = run.nodeStates[node.id]!;
    const completedAt = yield* timestamp;
    if (worker.resolver) {
      if (output?.status === "success" && output.basedOnReqVersion === run.reqVersion) {
        const resolved = yield* resolve(frame).pipe(
          Effect.catchTags({ TeamGitError: () => Effect.succeed(null) }),
        );
        if (resolved) return resolved;
      }
      return yield* commit(frame, {
        status: "paused_conflict",
        nodeStates: { resolver: { ...state, status: "failed", completedAt } },
      });
    }
    if (output === null) {
      if (worker.fallback < worker.profile.fallbacks.length) {
        const alternative = yield* startAgent(frame, node, worker.fallback + 1).pipe(Effect.option);
        if (alternative._tag === "Some") return alternative.value;
      }
      return yield* commit(frame, {
        status: "paused",
        nodeStates: { [node.id]: { ...state, status: "failed", completedAt } },
      });
    }
    const version = workerVersion(run, node.id, output, ctx.changes);
    const upstreamChanged =
      state.stale &&
      (validateTeamDag(run.dag).sourceDependencies.get(node.id)?.length ?? 0) > 0 &&
      worker.bases.some((base, i) => base !== run.integration?.repositories?.[i]?.integratedSha);
    if (version === "stale" || upstreamChanged || rebaseRequired) {
      const retry = canRework(state.reworkCount, node.maxReworks);
      return yield* commit(frame, {
        status: retry ? "running" : "paused",
        nodeStates: {
          [node.id]: retry
            ? { ...pending(run.reqVersion, state), stale: true, reworkCount: state.reworkCount + 1 }
            : { ...state, status: "blocked", stale: true, completedAt, output },
        },
      });
    }
    const settled = {
      ...state,
      stale: false,
      completedAt,
      output,
      basedOnReqVersion: output.basedOnReqVersion,
    };
    if (output.status !== "success")
      return yield* commit(
        frame,
        {
          status: "paused",
          nodeStates: { [node.id]: { ...settled, status: output.status } },
        },
        {
          effects: [
            wake(
              "blocked/" + node.id + "/" + worker.attempt,
              "Read the worker report and explain the blocker or amend the plan.",
            ),
          ],
        },
      );
    const audit = yield* workspaces.integrate(run, ctx, worker, node).pipe(
      Effect.catchTags({
        TeamGitError: (error) =>
          error.operation === "reject-changes" || error.operation === "allowedPaths"
            ? Effect.succeed({ violation: error.operation })
            : Effect.fail(error),
      }),
    );
    if ("violation" in audit) {
      const reason =
        "Worker edits violate " + audit.violation + ". The checkout was preserved for inspection.";
      return yield* commit(
        frame,
        {
          status: "paused",
          nodeStates: {
            [node.id]: {
              ...settled,
              status: "blocked",
              output: { ...output, status: "blocked", summary: reason },
            },
          },
        },
        { effects: [wake("audit/" + node.id + "/" + worker.attempt, reason)] },
      );
    }
    const { integration, conflict } = audit;
    const timeline: TeamStore.TimelineEntry[] = [];
    if (integration && audit.mergeStartedAt) {
      const entry = {
        nodeId: node.id,
        reqVersion: run.reqVersion,
        meta: { attempt: worker.attempt },
      };
      timeline.push(
        { ...entry, at: audit.mergeStartedAt, kind: "merge_started", summary: "Merge started" },
        {
          ...entry,
          at: yield* timestamp,
          kind: conflict ? "merge_conflict" : "merge_completed",
          summary: conflict ? "Merge conflict" : "Merge completed",
        },
      );
    }
    if (conflict)
      return yield* commit(
        frame,
        {
          status: "paused_conflict",
          integration,
          nodeStates: { [node.id]: { ...settled, status: "blocked" } },
        },
        { runtime: { ...ctx, conflict }, timeline },
      );
    const ledger = {
      ...run.ledger,
      facts: { ...run.ledger.facts, ...output.facts },
      stepArtifacts: { ...run.ledger.stepArtifacts, [node.id]: output.artifacts ?? [] },
    };
    return yield* commit(
      frame,
      {
        status: "running",
        integration,
        ledger,
        nodeStates: { [node.id]: { ...settled, status: "succeeded" } },
      },
      { timeline },
    );
  });

  const beginGate = Effect.fn("TeamEngine.beginGate")(function* (frame: Frame, node: NodeGate) {
    const { run } = frame;
    const gate = gateRequest(frame, node);
    if (!gate)
      return yield* commit(frame, {
        status: "paused",
        nodeStates: { [node.id]: { ...run.nodeStates[node.id]!, status: "blocked" } },
      });
    const { request, digest, grants } = gate;
    if (!approved(grants, "gate_command", digest)) {
      return yield* commit(frame, {
        status: "paused_approval",
        pendingActions: [
          {
            kind: "gate_command",
            actionId: "gate-" + digest,
            digest,
            nodeId: node.id,
            ...request.command,
          },
        ],
      });
    }
    if (run.integration) yield* workspaces.verify(run.integration, frame.ctx);
    const state = run.nodeStates[node.id]!;
    const attempt = state.attempt + 1;
    return yield* commit(
      frame,
      {
        status: "verifying",
        nodeStates: {
          [node.id]: {
            ...pending(run.reqVersion, state),
            status: "running",
            startedAt: yield* timestamp,
            attempt,
          },
        },
      },
      {
        effects: [
          {
            kind: "gate",
            effectId: `gate/${node.id}/${attempt}`,
            payload: { nodeId: node.id, attempt },
          },
        ],
      },
    );
  });

  const gateJob = Effect.fn("TeamEngine.gateJob")(function* (
    frame: Frame,
    node: NodeGate,
    id: string,
  ) {
    const { run, ctx } = frame;
    const { teamId, parentThreadId: threadId } = run;
    const state = run.nodeStates[node.id]!;
    const gate = gateRequest(frame, node);
    if (!gate) return yield* invalid("No command for this gate.");
    if (state.gate?.exitCode !== undefined) {
      const success = state.gate.exitCode === 0;
      const next: TeamNodeState = {
        ...state,
        status: success ? "succeeded" : "failed",
        completedAt: yield* timestamp,
      };
      if (success && run.integration) yield* workspaces.verify(run.integration, ctx);
      const patch: TeamRunChanges = state.stale
        ? { status: "running", nodeStates: { [node.id]: pending(run.reqVersion, state) } }
        : success
          ? { status: "running", nodeStates: { [node.id]: next } }
          : rework(run, node, next);
      yield* commit(frame, patch, {
        complete: id,
        effects:
          patch.status === "paused"
            ? [
                wake(
                  "gate-failed/" + node.id + "/" + state.attempt,
                  "Verification failed. Review the gate log and explain what needs attention.",
                ),
              ]
            : [],
        runtime:
          success && !state.stale && gate.request.command.cwd === "integration"
            ? { ...ctx, verifiedAfterConflict: true }
            : ctx,
      });
      return "again" as const;
    }
    if (jobs.has(teamId)) return "idle" as const;
    if (state.gate) {
      yield* commit(
        frame,
        { status: "paused", nodeStates: { [node.id]: { ...state, status: "blocked" } } },
        { complete: id },
      );
      return "idle" as const;
    }
    const update = (progress: TeamNodeState["gate"]) =>
      lock(threadId)(
        Effect.gen(function* () {
          const current = yield* load({ threadId, teamId });
          const active = current.run.nodeStates[node.id];
          if (
            terminal(current.run.status) ||
            active?.attempt !== state.attempt ||
            active.status !== "running"
          )
            return yield* invalid("This attempt is no longer active.");
          yield* commit(
            current,
            progress
              ? { nodeStates: { [node.id]: { ...active, gate: progress } } }
              : {
                  status: "paused",
                  nodeStates: {
                    [node.id]: { ...active, status: "failed", completedAt: yield* timestamp },
                  },
                },
            progress ? {} : { complete: id },
          );
        }),
      );
    const job = yield* runGate({
      ...gate.request,
      attempt: state.attempt,
      grants: gate.grants,
      artifacts,
      onProgress: update,
    }).pipe(
      Effect.asVoid,
      Effect.catchCause((cause) =>
        Effect.logWarning("Team gate stopped", {
          teamId,
          nodeId: node.id,
          interrupted: Cause.hasInterruptsOnly(cause),
        }).pipe(Effect.andThen(update(undefined)), Effect.ignore),
      ),
      Effect.ensuring(Effect.sync(() => jobs.delete(teamId)).pipe(Effect.andThen(signal(teamId)))),
      Effect.forkIn(scope),
    );
    jobs.set(teamId, job);
    return "idle" as const;
  });

  const publish = Effect.fn("TeamEngine.publish")(function* (frame: Frame) {
    const { ctx, run } = frame;
    if (!allDone(run) || ctx.conflict || ctx.verifiedAfterConflict === false)
      return yield* invalid("Verification is incomplete.");
    if ((yield* threads.getThreadShell(run.parentThreadId))?.activityRunStatus != null)
      return "wait" as const;
    const index =
      run.integration?.repositories?.findIndex(
        (repo) => !repo.published && repo.integratedSha !== repo.baseHeadSha,
      ) ?? -1;
    if (index < 0) {
      yield* commit(frame, { status: "completed" });
      return "again" as const;
    }
    const { action, integration } = yield* workspaces.publishAction(run, ctx, index);
    if (action.dirtyParentFiles.length) {
      yield* commit(frame, {
        status: "paused_dirty_parent",
        integration,
        pendingActions: [],
      });
      return "idle" as const;
    }
    if (!approved(ctx.grants ?? [], "publish_checkout", action.digest)) {
      yield* commit(frame, { status: "paused_approval", integration, pendingActions: [action] });
      return "idle" as const;
    }
    const result = yield* workspaces.publish(integration, ctx, index);
    yield* commit(frame, {
      status: result.status === "completed" ? "merging" : "paused_dirty_parent",
      integration: result.integration,
      pendingActions: [],
    });
    return "again" as const;
  });

  const step = Effect.fn("TeamEngine.step")(function* (ref: Ref) {
    const frame = yield* load(ref);
    const { run, ctx } = frame;
    const { teamId } = run;
    const inbox = yield* store.listPendingEffects(teamId);
    const complete = (effectId: string) => store.completeEffect({ teamId, effectId });
    if (terminal(run.status)) {
      for (const task of inbox) {
        if (task.kind === "archive") {
          if (jobs.has(teamId) || questions.has(teamId)) return "wait" as const;
          const archived = yield* Effect.forEach(Object.values(ctx.workers), (worker) =>
            agents.archive(run, worker),
          );
          if (archived.some((ok) => !ok)) return "wait" as const;
          yield* workspaces.cleanup(run, ctx);
        }
        yield* complete(task.effectId);
      }
      return "stop" as const;
    }
    const workers = Object.values(ctx.workers).filter(
      (w) =>
        run.nodeStates[w.nodeId]?.childThreadId === w.threadId &&
        run.nodeStates[w.nodeId]?.status === "running" &&
        w.runId !== null,
    );
    if (workers.length || run.pendingWorkerRequests.length) {
      const pendingWorkerRequests = yield* agents.requests(workers);
      if (!Equal.equals(pendingWorkerRequests, run.pendingWorkerRequests)) {
        yield* commit(frame, { pendingWorkerRequests });
        return "again" as const;
      }
    }
    const priority = (task: Intent) => (task.kind === "question" || task.kind === "wake" ? 0 : 1);
    for (const task of inbox.toSorted((a, b) => priority(a) - priority(b))) {
      const { nodeId, threadId, attempt, text } = yield* intent(task.payload);
      const action = recoveryAction(run, task.kind, nodeId, attempt);
      if (action === "discard") {
        yield* complete(task.effectId);
        continue;
      }
      if (task.kind === "question" && text) {
        if (!questions.has(teamId)) {
          const question = yield* agents
            .question(run, task.effectId, text)
            .pipe(
              Effect.retry({ times: 1 }),
              Effect.ignore({ log: true }),
              Effect.andThen(complete(task.effectId)),
              Effect.ignoreCause({ log: true }),
              Effect.ensuring(
                Effect.sync(() => questions.delete(teamId)).pipe(Effect.andThen(signal(teamId))),
              ),
              Effect.forkIn(scope),
            );
          questions.set(teamId, question);
        }
        continue;
      }
      if (task.kind === "wake" && text) {
        const runId = yield* agents.wake(run, task.effectId, text);
        if (
          ctx.pendingChanges?.length &&
          task ===
            inbox.findLast(
              (item) =>
                item.kind === "wake" &&
                (item.effectId.startsWith("change/") || item.effectId.startsWith("post-conflict/")),
            )
        ) {
          yield* commit(
            frame,
            {},
            {
              runtime: { ...ctx, pendingChangeTurn: { runId, count: ctx.pendingChanges.length } },
              complete: task.effectId,
            },
          );
        } else yield* complete(task.effectId);
        return "again" as const;
      }
      if (run.status.startsWith("paused") || (ctx.pendingChanges?.length && !ctx.conflict))
        continue;
      const node = nodeId ? getNode(run, nodeId) : undefined;
      const worker = threadId ? ctx.workers[threadId] : undefined;
      if (task.kind === "worker" && worker && node?.kind === "agent") {
        if (!worker.runId) {
          if (!(yield* threads.getThreadShell(worker.threadId)))
            yield* workspaces.provision(ctx, worker);
          const runId = yield* agents.launch(run, node, worker).pipe(
            Effect.catchTags({
              ThreadManagementProviderInstanceDisabledError: () => Effect.succeed(null),
            }),
          );
          if (runId === null) {
            yield* finishWorker(frame, worker, node, null);
            return "again" as const;
          }
          yield* commit(
            frame,
            {},
            {
              runtime: {
                ...ctx,
                workers: { ...ctx.workers, [worker.threadId]: { ...worker, runId } },
              },
              complete: task.effectId,
            },
          );
        } else yield* complete(task.effectId);
        return "again" as const;
      }
      if (task.kind === "steer" && worker && node?.kind === "agent") {
        yield* agents
          .send(
            run,
            worker,
            "steer",
            [
              renderWorkerPromptSnapshot(run.ledger),
              node.task,
              "Use these requirements for your structured result.",
            ].join("\n"),
            task.effectId,
          )
          .pipe(Effect.catchTags({ ThreadManagementNoSteerableRunError: () => Effect.void }));
        yield* complete(task.effectId);
        return "again" as const;
      }
      if (task.kind === "gate" && node?.kind === "gate")
        return yield* gateJob(frame, node, task.effectId);
    }
    if (ctx.pendingChanges?.length && !ctx.conflict) {
      // All queued change wakes above have been sent. Only the latest one can release scheduling.
      const turn = ctx.pendingChangeTurn;
      if (!turn) {
        // Older persisted runs did not record the coordinator turn after dispatch.
        yield* commit(
          frame,
          {},
          {
            effects: [
              wake(
                "change/recover/" + run.seq,
                "Review the outstanding requirement changes and amend if needed.",
              ),
            ],
          },
        );
        return "again" as const;
      }
      const { runs } = yield* threads.getThreadRecords(run.parentThreadId, ["runs"], {
        runIds: [turn.runId],
      });
      const current = runs.find((row) => row.id === turn.runId);
      if (current && !ThreadManagement.isTerminalRunStatus(current.status)) return "wait" as const;
      yield* commit(frame, current?.status === "completed" ? {} : { status: "paused" }, {
        runtime: acknowledgeChanges(ctx, turn.runId),
      });
      return "again" as const;
    }
    if (run.status.startsWith("paused") || run.status === "planning")
      return workers.length ? ("wait" as const) : ("idle" as const);
    if (ctx.finishRequested) {
      if (questions.has(teamId)) return "idle" as const;
      return yield* publish(frame);
    }
    if (!run.integration && ctx.checkouts.length) {
      const integration = yield* workspaces.prepare(teamId, ctx);
      yield* commit(frame, { integration });
      return "again" as const;
    }
    if (!ctx.conflict) {
      const phaseIndex = run.dag.phases.findIndex((phase) =>
        phase.nodes.some((node) => run.nodeStates[node.id]?.status !== "succeeded"),
      );
      const milestone = `phase/${run.reqVersion}/${phaseIndex}`;
      if (phaseIndex > 0 && !ctx.milestones.includes(milestone)) {
        yield* commit(
          frame,
          {},
          {
            runtime: { ...ctx, milestones: [...ctx.milestones, milestone] },
            effects: [
              wake(
                milestone,
                `Phase ${phaseIndex} completed. Briefly report progress while the next phase runs.`,
              ),
            ],
          },
        );
        return "again" as const;
      }
      const parallel = ctx.checkouts.length > 0 && workers.every((w) => w.isolated);
      const next = readyNodes(run).find(
        (node) =>
          !workers.length || (parallel && node.kind === "agent" && node.isolation === "worktree"),
      );
      if (next) {
        if (next.kind === "agent") yield* startAgent(frame, next);
        else yield* beginGate(frame, next);
        return "again" as const;
      }
    }
    const graph = validateTeamDag(run.dag);
    const head = ctx.conflict
      ? "resolver"
      : graph.order.find((id) => run.nodeStates[id]?.status !== "succeeded");
    if (head) {
      // An amendment can reopen a prerequisite while its consumers occupy every slot.
      // Drain active workers in topological order and require rework whenever any unsettled
      // prerequisite can still impact the worker; independent workers can still integrate.
      const worker =
        workers.find((w) => w.nodeId === head) ??
        (!ctx.conflict && run.nodeStates[head]?.status === "pending"
          ? graph.order.flatMap((id) => workers.filter((w) => w.nodeId === id))[0]
          : undefined);
      const node = worker && getNode(run, worker.nodeId);
      if (!worker || node?.kind !== "agent") {
        yield* commit(frame, { status: ctx.conflict ? "paused_conflict" : "paused" });
        return "idle" as const;
      }
      const result = yield* agents.result(run, worker);
      if (result === undefined) return "wait" as const;
      const unsettled = graph.order.filter(
        (id) => id !== worker.nodeId && run.nodeStates[id]?.status !== "succeeded",
      );
      const rebaseRequired =
        worker.nodeId !== head && computeImpactClosure(run.dag, unsettled).includes(worker.nodeId);
      yield* finishWorker(frame, worker, node, result, rebaseRequired);
      return "again" as const;
    }
    const milestone = `synthesis/${run.reqVersion}/${Object.values(run.nodeStates)
      .map((s) => s.attempt)
      .join("-")}`;
    if (!ctx.milestones.includes(milestone)) {
      yield* commit(
        frame,
        { status: "verifying" },
        {
          runtime: { ...ctx, milestones: [...ctx.milestones, milestone] },
          effects: [
            wake(
              milestone + "/" + run.seq,
              ctx.verifiedAfterConflict === false
                ? "Add and run an integration verification gate after conflict resolution."
                : "All nodes have settled. Review the ledger, synthesize results, and call finish if complete.",
            ),
          ],
        },
      );
      return "again" as const;
    }
    return "idle" as const;
  });

  const start = Effect.fn("TeamEngine.start")(function* (ref: Ref) {
    const queue = yield* Queue.sliding<void>(1);
    if (signals.has(ref.teamId)) return yield* signal(ref.teamId);
    signals.set(ref.teamId, queue);
    const loop = Effect.gen(function* () {
      while (true) {
        const next = yield* lock(ref.threadId)(
          step(ref).pipe(
            Effect.catch((error) =>
              Effect.gen(function* () {
                yield* Effect.logWarning("Team operation paused", {
                  teamId: ref.teamId,
                  stage: error._tag,
                });
                const frame = yield* load(ref);
                if (terminal(frame.run.status)) return "wait" as const;
                const status = frame.ctx.conflict
                  ? "paused_conflict"
                  : frame.ctx.finishRequested
                    ? "paused_dirty_parent"
                    : "paused";
                if (frame.run.status !== status) yield* commit(frame, { status });
                return "idle" as const;
              }),
            ),
          ),
        );
        if (next === "stop") break;
        if (next === "idle") yield* Queue.take(queue);
        if (next === "wait") yield* Queue.take(queue).pipe(Effect.timeoutOption("1 second"));
      }
    });
    yield* loop.pipe(
      Effect.ensuring(Effect.sync(() => signals.delete(ref.teamId))),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );
  });

  return {
    agents,
    workspaces,
    capabilities,
    changes,
    notify,
    lock,
    load,
    commit,
    resolve,
    start,
    startAgent,
  };
});
