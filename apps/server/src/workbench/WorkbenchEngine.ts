import {
  ThreadId,
  WorkbenchRpcError,
  type Attempt,
  type EnvironmentId,
  type FrozenInput,
  type Opinion,
  type PendingAction,
  type Spec,
  type SpecPatch,
  type SpecProposal,
  type Wave,
  type WaveTarget,
  type WorkbenchControlInput,
  type WorkbenchResolveActionInput,
  type WorkbenchStartWaveInput,
} from "@t3tools/contracts";
import { applySpecPatch, specExcerpt } from "@t3tools/shared/workbench";
import * as Schema from "effect/Schema";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as Effect from "effect/Effect";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";
import { reduceCouncil } from "./CouncilReducer.ts";
import { reduceProbe, type ProbeOutput } from "./ProbeReducer.ts";
import * as WorkbenchStore from "./WorkbenchStore.ts";
import type { State, Transition, WorkbenchEffect } from "./WorkbenchStore.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as TeamWorkspaces from "../team/TeamWorkspaces.ts";
import * as BuildRunner from "./BuildRunner.ts";
import * as Workers from "./WorkbenchWorkers.ts";
import { invalid, refused } from "./WorkbenchWorkers.ts";

// Decode only the immutable portion. Each round replaces the prior anonymous summary.
const frozenPacket = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      intent: Schema.String,
      instructions: Schema.optionalKey(Schema.String),
      habits: Schema.optionalKey(Schema.String),
      spec: Schema.optionalKey(Schema.String),
      diff: Schema.optionalKey(Schema.String),
      artifactId: Schema.optionalKey(Schema.String),
    }),
  ),
);

const currentAttempts = (wave: Wave, attempts: readonly Attempt[]) => {
  const latest = new Map<string, Attempt>();
  for (const a of attempts) {
    if (a.round === wave.round && (latest.get(a.slotId)?.generation ?? 0) < a.generation)
      latest.set(a.slotId, a);
  }
  return [...latest.values()];
};
const isActive = (a: Attempt) =>
  a.status === "running" || a.status === "queued" || a.status === "waiting";
const nextWave = (wave: Wave, at: string): Wave => ({
  ...wave,
  revision: wave.revision + 1,
  updatedAt: at,
});
const queued = (
  wave: Wave,
  p: Workers.Participant,
  slotId: string,
  generation: number,
): Attempt => {
  const id = wave.id + "-" + slotId + "-" + generation;
  return {
    id,
    waveId: wave.id,
    slotId,
    generation,
    round: wave.round,
    input: wave.input,
    ...p,
    childThreadId: ThreadId.make("workbench/" + id),
    status: "queued",
  };
};

function freeze(spec: Spec, target: WaveTarget, artifactIds: readonly string[]) {
  const selected =
    target.kind === "diff"
      ? []
      : target.kind === "block"
        ? spec.blocks.filter((b) => b.blockId === target.blockId)
        : spec.blocks;
  if (target.kind === "block" && !selected.length) throw invalid("Unknown block.");
  const { text, blocks } = specExcerpt({ ...spec, blocks: selected });
  const input: FrozenInput = {
    specRevision: spec.specRevision,
    blockVersions: Object.fromEntries(blocks.map((b) => [b.blockId, b.blockVersion])),
    sourceRefs: blocks.flatMap((b) => (b.kind === "evidence" ? [b.content.source] : [])),
    artifactIds,
    reads: blocks.map((b) => b.blockId),
    target,
  };
  return { input, material: target.kind === "diff" ? "" : text };
}
type Prepared = Effect.Success<ReturnType<Effect.Success<typeof Workers.make>["prepare"]>>;
export function startWave(
  state: State,
  request: WorkbenchStartWaveInput,
  prepared: Prepared,
  diff?: { body: string; target: WaveTarget },
): Transition {
  const { spec, id, at } = state;
  const { kind, intent, overrides } = request;
  if (kind !== "probe" && kind !== "council") throw invalid("Isolated work requires a checkout.");
  if (request.target?.kind === "diff" && (!diff || kind !== "council"))
    throw invalid("A diff requires a Council.");
  const budget = overrides?.budget ?? {
    maxRounds: 3,
    maxAttempts: Math.max(12, prepared.participants.length * 3),
    timeoutMs: 600000,
  };
  if (prepared.participants.length > budget.maxAttempts)
    throw new WorkbenchRpcError({
      code: "budget_exhausted",
      message: "Insufficient attempt budget.",
    });
  const artifact = diff ? { id: "diff-" + id, kind: "diff" as const, body: diff.body } : undefined;
  const { input, material } = freeze(
    spec,
    diff?.target ?? request.target ?? { kind: "spec" },
    artifact ? [artifact.id] : [],
  );
  const wave: Wave = {
    id: "wave-" + id,
    specId: spec.id,
    parentThreadId: spec.ownerThreadId,
    kind,
    intent,
    input,
    status: "running",
    revision: 1,
    round: 1,
    createdAt: at,
    updatedAt: at,
    budget,
    waitReasons: [],
    publishOutcome: "none",
    ...(prepared.diversityUnverified ? { diversityUnverified: true } : {}),
  };
  const packet = JSON.stringify({
    intent,
    instructions: overrides?.instructions,
    habits: prepared.habits,
    ...(artifact ? { diff: artifact.body, artifactId: artifact.id } : { spec: material }),
  });
  return {
    wave,
    context: { ...prepared.context, packet },
    attempts: prepared.participants.map((p, i) => queued(wave, p, "slot-" + (i + 1), 1)),
    ...(artifact ? { artifact } : {}),
  };
}

function boundAction(
  environmentId: EnvironmentId,
  state: State,
  proposal?: SpecProposal,
  wave?: Wave,
): PendingAction {
  const binding = {
    environmentId,
    projectId: state.spec.projectId,
    threadId: state.spec.ownerThreadId,
    specId: state.spec.id,
    proposal,
    waveId: wave?.id,
    revision: wave?.revision,
    round: wave?.round,
    cwd: state.context?.cwd,
    skills: state.context?.skills,
    packetDigest: state.context ? WorkbenchStore.canonicalDigest(state.context.packet) : undefined,
    input: wave?.input,
    summary: wave?.summary,
    grant: state.context?.grant,
  };
  return {
    actionId: "action-" + state.id,
    digest: WorkbenchStore.canonicalDigest(binding),
    ...(proposal
      ? { kind: "accept_spec_patch", blockId: proposal.blockId, proposalId: proposal.proposalId }
      : { kind: "resolve_decision", waveId: wave!.id }),
  };
}
export function patchSpec(
  environmentId: EnvironmentId,
  state: State,
  patch: SpecPatch,
  human: boolean,
): Transition {
  const edit = applySpecPatch(
    state.spec,
    patch,
    human ? "human" : "agent",
    state.at,
    "proposal-" + state.id,
    state.base,
  );
  return {
    edits: [edit],
    ...(edit.proposal ? { action: boundAction(environmentId, state, edit.proposal) } : {}),
  };
}
export function resolveAction(
  environmentId: EnvironmentId,
  state: State,
  request: WorkbenchResolveActionInput,
): Transition {
  const action = state.actions.find((a) => a.actionId === request.actionId);
  if (!action || action.digest !== request.digest || action.kind !== request.kind)
    throw refused("Invalid or expired action.");
  const removeAction = action.actionId;
  const accepted = request.decision === "accept";
  if (action.kind === "accept_spec_patch") {
    const proposal = state.proposals.find((p) => p.proposalId === action.proposalId);
    if (!proposal || boundAction(environmentId, state, proposal).digest !== action.digest)
      throw refused("Stale proposal.");
    const edits = accepted
      ? [
          applySpecPatch(
            state.spec,
            {
              blockId: proposal.blockId,
              expectedBlockVersion: proposal.expectedBlockVersion,
              // Evidence can be reordered but its citation can never be overwritten.
              ...(proposal.proposedContent.kind === "evidence"
                ? {}
                : { value: proposal.proposedContent }),
              ...(proposal.order === undefined ? {} : { order: proposal.order }),
            },
            "human",
            state.at,
            state.id,
            state.base,
          ),
        ]
      : [];
    return {
      removeAction,
      edits,
      proposal: { ...proposal, status: accepted ? "accepted" : "rejected" },
    };
  }
  const wave = state.wave;
  if (
    action.kind !== "resolve_decision" ||
    !wave ||
    wave.id !== action.waveId ||
    !wave.summary ||
    boundAction(environmentId, state, undefined, wave).digest !== action.digest
  )
    throw refused("Stale decision.");
  const completed = { ...nextWave(wave, state.at), completedAt: state.at, waitReasons: [] };
  if (!accepted) return { wave: { ...completed, status: "cancelled" }, removeAction };
  const choice = wave.summary.options.find((o) => o.option === request.option);
  if (request.customDecision && request.option) throw invalid("Choose one decision.");
  const conclusion = request.customDecision ?? choice?.option;
  if (!conclusion) throw invalid("Choose an option from this Council.");
  const sourceRef = choice?.opinionRefs[0];
  const rationale =
    request.rationale ?? (sourceRef ? state.opinions.get(sourceRef)?.rationale : wave.intent);
  if (!rationale) throw invalid("Missing decision rationale.");
  const target = wave.input.target;
  const existing =
    target.kind === "block"
      ? state.spec.blocks.find((b) => b.blockId === target.blockId && b.kind === "decision")
      : undefined;
  const edit = applySpecPatch(
    state.spec,
    {
      blockId: existing?.blockId ?? "decision-" + wave.id,
      expectedBlockVersion: existing?.blockVersion ?? 0,
      value: {
        kind: "decision",
        content: {
          conclusion,
          rationale,
          sourceWaveId: wave.id,
          ...(sourceRef ? { sourceRef } : {}),
        },
      },
    },
    "council",
    state.at,
    state.id,
    state.base,
  );
  return { wave: { ...completed, status: "succeeded" }, edits: [edit], removeAction };
}

type Result = { kind: "evidence"; value: ProbeOutput } | { kind: "opinion"; value: Opinion };
function activeAttempt(state: State, job: WorkbenchEffect) {
  const { wave } = state;
  if (!wave || !(wave.status === "running" || wave.waitReasons.includes("paused"))) return;
  return currentAttempts(wave, state.attempts).find(
    (a) => a.id === job.attemptId && a.generation === job.generation && isActive(a),
  );
}
export function finishAttempt(
  environmentId: EnvironmentId,
  state: State,
  job: WorkbenchEffect,
  result?: Result,
  error?: string,
  expired = false,
): Transition | null {
  const active = activeAttempt(state, job);
  if (!active) return null;
  const { spec, at } = state;
  const wave = nextWave(state.wave!, at);
  const artifact = result
    ? { id: "result-" + active.id, kind: result.kind, body: JSON.stringify(result.value) }
    : undefined;
  const done: Attempt = {
    ...active,
    completedAt: at,
    ...(artifact
      ? { status: "succeeded", resultRef: artifact.id }
      : { status: expired ? "stale" : "failed", error: error ?? "Worker failed." }),
  };
  const changes: Transition = {
    wave,
    attempts: [done],
    ...(artifact ? { artifact } : {}),
    ...(result?.kind === "evidence"
      ? { edits: reduceProbe(spec, result.value, active.id, at).edits }
      : {}),
  };
  const round = currentAttempts(wave, state.attempts).map((a) => (a.id === done.id ? done : a));
  if (round.some(isActive)) return changes;
  const success = round.some((a) => a.status === "succeeded");
  if (wave.kind === "probe")
    return {
      ...changes,
      wave: {
        ...wave,
        waitReasons: [],
        status: round.every((a) => a.status === "succeeded") ? "succeeded" : "failed",
        completedAt: at,
      },
    };
  const opinions = new Map(state.opinions);
  if (artifact && result?.kind === "opinion") opinions.set(artifact.id, result.value);
  const summary = reduceCouncil(
    round.map((a) => {
      const opinion = a.resultRef && opinions.get(a.resultRef);
      return {
        slotId: a.slotId,
        attemptId: a.id,
        ...(opinion && a.resultRef ? { result: { opinion, opinionRef: a.resultRef } } : {}),
      };
    }),
  );
  if (!success)
    return {
      ...changes,
      wave: { ...wave, summary, status: "failed", waitReasons: [], completedAt: at },
    };
  const waiting: Wave = { ...wave, summary, status: "waiting", waitReasons: ["user_decision"] };
  return {
    ...changes,
    wave: waiting,
    action: boundAction(environmentId, state, undefined, waiting),
  };
}

export function control(
  state: State,
  input: WorkbenchControlInput,
  limit: DispatchModes,
  human = true,
): Transition {
  const { wave, context, at } = state;
  if (!wave || !context) throw invalid("Unknown wave.");
  if (wave.revision !== input.expectedRevision)
    throw new WorkbenchRpcError({
      code: "revision_conflict",
      message: "Wave has changed.",
      currentRevision: wave.revision,
    });
  const current = currentAttempts(wave, state.attempts);
  const remove = state.actions.find((a) => a.waveId === wave.id);
  const dismiss = remove ? { removeAction: remove.actionId } : {};
  const next = nextWave(wave, at);
  const narrowed = {
    ...context,
    human: context.human && human,
    grant: { ...context.grant, ...Workers.intersectLimits(context.grant, limit, undefined) },
  };
  if (input.command === "cancel" && ["queued", "running", "waiting"].includes(wave.status)) {
    return {
      ...dismiss,
      wave: { ...next, status: "cancelled", waitReasons: [], completedAt: at },
      attempts: current
        .filter(isActive)
        .map((a) => ({ ...a, status: "cancelled", completedAt: at })),
    };
  }
  if (input.command === "pause" && wave.status === "running")
    return { wave: { ...next, status: "waiting", waitReasons: ["paused"] } };
  if (input.command === "resume" && wave.waitReasons.includes("paused"))
    return { wave: { ...next, status: "running", waitReasons: [] }, context: narrowed };
  const another = input.command === "next_round";
  const retry = input.command === "retry";
  if (
    (!another && !retry) ||
    current.some(isActive) ||
    wave.status === "cancelled" ||
    wave.status === "succeeded" ||
    (another && (!wave.summary || !remove))
  )
    throw invalid("This wave cannot be controlled in its current state.");
  const slots = another
    ? current
    : current.filter(
        (a) =>
          (!input.slotId || a.slotId === input.slotId) &&
          (a.status === "failed" || a.status === "stale"),
      );
  if (!slots.length) throw invalid("No failed participant to retry.");
  if (
    state.attempts.length + slots.length > wave.budget.maxAttempts ||
    (another && wave.round >= wave.budget.maxRounds)
  )
    throw new WorkbenchRpcError({ code: "budget_exhausted", message: "Wave budget exhausted." });
  const { summary, completedAt: _completedAt, ...rest } = next;
  const restarted: Wave = {
    ...rest,
    round: wave.round + Number(another),
    status: "running",
    waitReasons: [],
  };
  const attempts = slots.map((a) =>
    queued(
      restarted,
      { model: a.model!, modelIdentity: a.modelIdentity!, readOnly: a.readOnly },
      a.slotId,
      a.generation + 1,
    ),
  );
  let packet = context.packet;
  if (another && summary) {
    // Even a short excerpt of a rationale may be the entire critique. Share aggregate
    // choices, risks and questions only, and strip peer references echoed in those fields.
    const anonymous = (text: string) =>
      state.attempts.reduce(
        (value, attempt) => (attempt.resultRef ? value.replaceAll(attempt.resultRef, "…") : value),
        text,
      );
    packet = JSON.stringify({
      ...frozenPacket(context.packet),
      previous: summary.options.map((group) => ({
        option: anonymous(group.option),
        responses: group.opinionRefs.length,
      })),
      blindSpots: summary.blindSpots.map(anonymous),
      openQuestions: summary.openQuestions.map(anonymous),
    });
  }
  return { ...dismiss, wave: restarted, attempts, context: { ...narrowed, packet } };
}

export const make = Effect.gen(function* () {
  const workers = yield* Workers.make;
  const store = yield* WorkbenchStore.WorkbenchStore;
  const environmentId = yield* (yield* ServerEnvironment.ServerEnvironment).getEnvironmentId;
  const scope = yield* Effect.scope;
  const io = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const candidates = yield* TeamWorkspaces.makeCandidates.pipe(Effect.orDie);
  // A cancelled dispatch can still own a scoped subprocess. Join its finalizers
  // before archiving or inspecting the worktree, regardless of cleanup job order.
  const running = new Map<string, Fiber.Fiber<unknown, unknown>>();
  const stop = (attempt: Attempt) => {
    const fiber = running.get(attempt.id);
    return fiber && (attempt.status === "cancelled" || attempt.status === "stale")
      ? Fiber.interrupt(fiber).pipe(Effect.asVoid)
      : Effect.void;
  };
  const build = BuildRunner.make(store, workers, candidates, environmentId, stop);
  const jobs = new Set<string>();
  const dispatch = Effect.fn("WorkbenchEngine.dispatch")(function* (job: WorkbenchEffect) {
    if (job.kind === "dispatch") running.set(job.attemptId, yield* Effect.fiber);
    const work = yield* store.work(job);
    if (!work) return;
    const { wave, attempt, projectId } = work;
    const resource = { threadId: job.threadId, waveId: job.waveId, projectId };
    if (job.kind === "cleanup") {
      if (wave.kind === "build" || wave.kind === "arena") yield* stop(attempt);
      yield* workers.cleanup(wave, attempt);
      yield* store.retire(job);
      return;
    }
    if (wave.kind === "build" || wave.kind === "arena") return yield* build(job);
    if (wave.status !== "running") return;
    const perform = Effect.gen(function* () {
      const begun = yield* store.transact(resource, (state) => {
        const a = activeAttempt(state, job);
        if (!a || state.wave?.status !== "running") return null;
        return {
          wave: nextWave(state.wave, state.at),
          attempts: [{ ...a, status: "running", startedAt: a.startedAt ?? state.at }],
        };
      });
      if (!begun) return;
      // A concurrent cancel replaces dispatch with cleanup. Resume can also narrow the grant.
      const claimed = yield* store.work(job);
      if (!claimed || claimed.wave.status !== "running") return;
      const { context } = claimed;
      const runId = yield* workers.launch(claimed.wave, claimed.attempt, context);
      const registered = yield* store.transact(resource, (state) => {
        const a = activeAttempt(state, job);
        if (!a) return null;
        return { wave: nextWave(state.wave!, state.at), attempts: [{ ...a, runId }] };
      });
      if (!registered) {
        yield* workers.cleanup(wave, { ...attempt, runId });
        return;
      }
      const output = yield* workers.result(wave, { ...attempt, runId }, context, projectId);
      if (output.kind === "opinion" || output.kind === "evidence")
        yield* store.transact(resource, (state) =>
          finishAttempt(environmentId, state, job, output),
        );
    });
    const elapsed = attempt.startedAt
      ? (yield* Clock.currentTimeMillis) - Date.parse(attempt.startedAt)
      : 0;
    const remaining = wave.budget.timeoutMs - elapsed;
    if (remaining <= 0) {
      yield* store.transact(resource, (state) =>
        finishAttempt(
          environmentId,
          state,
          job,
          undefined,
          "Attempt expired during recovery.",
          true,
        ),
      );
      return;
    }
    yield* perform.pipe(
      Effect.timeout(remaining),
      Effect.catch((cause) =>
        store.transact(resource, (state) =>
          finishAttempt(
            environmentId,
            state,
            job,
            undefined,
            WorkbenchStore.failure(cause).message,
          ),
        ),
      ),
    );
  });
  const start = Effect.fn("WorkbenchEngine.start")(function* (
    waveId?: string,
  ): Effect.fn.Return<void, WorkbenchRpcError> {
    for (const job of yield* store.effects(waveId)) {
      const key = job.kind + "/" + job.attemptId;
      if (jobs.has(key)) continue;
      jobs.add(key);
      yield* dispatch(job).pipe(
        Effect.provide(io),
        Effect.tapCause(() =>
          Effect.logWarning("Workbench worker operation failed.", {
            kind: job.kind,
            attemptId: job.attemptId,
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (job.kind === "dispatch") running.delete(job.attemptId);
            jobs.delete(key);
          }),
        ),
        // Leave a failed durable effect for recovery instead of spinning on the same I/O error.
        Effect.andThen(
          job.kind === "dispatch" ? Effect.suspend(() => start(job.waveId)) : Effect.void,
        ),
        Effect.ignoreCause,
        Effect.forkIn(scope),
      );
    }
  });
  return { start, workers, environmentId, candidates };
});
