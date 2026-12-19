import {
  WorkbenchRpcError,
  type ArenaState,
  type Attempt,
  type EnvironmentId,
  type PendingAction,
  type Wave,
  type WorkbenchControlInput,
  type WorkbenchResolveActionInput,
  type WorkbenchStartWaveInput,
} from "@t3tools/contracts";
import type * as Effect from "effect/Effect";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";
import { gateDigest } from "../team/TeamGateRunner.ts";
import type { FrozenCheckout } from "../team/TeamGitSnapshot.ts";
import { verificationRequest } from "../team/TeamWorkspaces.ts";
import { freeze, gateCommand, job, type Finish } from "./BuildReducer.ts";
import {
  canonicalDigest,
  type State,
  type Transition,
  type WaveContext,
} from "./WorkbenchStore.ts";
import { intersectLimits, invalid, refused, type make } from "./WorkbenchWorkers.ts";

type Prepared = Effect.Success<ReturnType<Effect.Success<typeof make>["prepareArena"]>>;
type Plan = NonNullable<WaveContext["arena"]>;
type Context = WaveContext & { arena: Plan };
type Race = Wave & { arena: ArenaState };
type Entry = ArenaState["participants"][number];
type Location = (waveId: string, id: string) => string;
type Scope = { env: EnvironmentId; state: State; wave: Race; context: Context; location: Location };
const active = (a: Attempt) =>
  a.status === "queued" || a.status === "running" || a.status === "waiting";
const gateSlot = (p: Entry) => "@gate-" + p.slotId;
const base = (wave: Race) => wave.arena.frozenInputSha ?? wave.arena.baseSha;
function current(env: EnvironmentId, state: State, location: Location): Scope {
  if (!state.wave?.arena || !state.context?.arena) throw invalid("Unknown Arena.");
  return {
    env,
    state,
    location,
    context: { ...state.context, arena: state.context.arena },
    wave: {
      ...state.wave,
      arena: state.wave.arena,
      revision: state.wave.revision + 1,
      updatedAt: state.at,
    },
  };
}
export function candidate(arena: ArenaState, id: string | undefined) {
  const item = arena.candidates.find((c) => c.id === id);
  if (!item) throw invalid("Unknown Arena candidate.");
  return item;
}
function eligible(wave: Race, p: Entry) {
  if (!p.candidateId || p.gate.status !== "passed" || p.gate.exitCode !== 0) return false;
  const repo = candidate(wave.arena, p.candidateId).repositories[0]!;
  return p.gate.sha === repo.sealedSha && repo.baseSha === base(wave);
}
function update(wave: Race, entry: Entry): Race {
  return {
    ...wave,
    arena: {
      ...wave.arena,
      participants: wave.arena.participants.map((p) => (p.slotId === entry.slotId ? entry : p)),
    },
  };
}
function worker({ wave, context, state, location }: Scope, index: number) {
  return job(wave, "slice", state.attempts, location, {
    participant: context.arena.participants[index]!,
    slot: wave.arena.participants[index]!.slotId,
    baseSha: base(wave),
  });
}
function gateJob({ wave, state, location }: Scope, p: Entry) {
  const c = candidate(wave.arena, p.candidateId);
  return {
    ...job(wave, "gate", state.attempts, location, {
      slot: gateSlot(p),
      baseSha: c.repositories[0]!.sealedSha,
    }),
    candidateId: c.id,
  };
}
// Sibling progress and log chunks must not expire an unrelated gate approval.
function action(
  { env, state, wave, context }: Scope,
  kind: PendingAction["kind"],
  p?: Entry,
  actionId = "action-" + state.id + "-" + (p?.slotId ?? "launch"),
): PendingAction {
  const { checkout, participants, allowedPaths, gateTemplate, requireDiversity } = context.arena;
  const c = p ? candidate(wave.arena, p.candidateId) : undefined;
  return {
    kind,
    actionId,
    waveId: wave.id,
    ...(c ? { candidateId: c.id } : {}),
    digest: canonicalDigest({
      env,
      projectId: state.spec.projectId,
      threadId: wave.parentThreadId,
      waveId: wave.id,
      actionId,
      kind,
      targetCheckout: checkout,
      participants,
      allowedPaths,
      gateTemplate,
      requireDiversity,
      grant: context.grant,
      skills: context.skills,
      packet: context.packet,
      input: wave.input,
      candidate: c,
      gate: p?.gate,
      previous: wave.arena.publishedId ? candidate(wave.arena, wave.arena.publishedId) : null,
      publish:
        kind === "choose_candidate" || kind === "publish_checkout" ? "publish_checkout" : undefined,
    }),
  };
}
function check(scope: Scope, a: PendingAction | undefined) {
  const p = scope.wave.arena.participants.find(
    (item) => item.candidateId && item.candidateId === a?.candidateId,
  );
  if (
    !a ||
    a.waveId !== scope.wave.id ||
    (a.kind !== "request_capability" && !p) ||
    action(scope, a.kind, p, a.actionId).digest !== a.digest
  )
    throw refused("Expired Arena approval.");
  return p;
}
function launch(scope: Scope): Transition {
  const { wave, context, state, location } = scope;
  if (wave.arena.participants.length > wave.budget.maxAttempts)
    throw new WorkbenchRpcError({
      code: "budget_exhausted",
      message: "Insufficient Arena attempt budget.",
    });
  return {
    wave,
    context,
    waveActions: [],
    attempts: wave.arena.frozenInputSha
      ? [job(wave, "freeze", state.attempts, location)]
      : wave.arena.participants.map((_, i) => worker(scope, i)),
  };
}
function entries(prepared: Prepared, plan: Plan, sha: string): Entry[] {
  return prepared.participants.map(({ model }, i) => ({
    slotId: "slot-" + (i + 1),
    model,
    gate: {
      status: "pending",
      command: gateCommand(plan.gateTemplate, sha),
    },
  }));
}
export function start(
  env: EnvironmentId,
  state: State,
  request: WorkbenchStartWaveInput,
  prepared: Prepared,
  checkout: FrozenCheckout,
  frozenInputSha: string | undefined,
  location: Location,
): Transition {
  const { spec, at } = state;
  const target = request.target;
  const slice =
    target?.kind === "block" ? spec.blocks.find((b) => b.blockId === target.blockId) : undefined;
  if (
    target?.kind === "diff" ||
    (target?.kind === "block" && slice?.kind !== "slice") ||
    request.overrides?.slices
  )
    throw invalid("Choose one spec slice or provide an Arena task.");
  const task = slice?.kind === "slice" ? { id: slice.blockId, ...slice.content } : undefined;
  const context: Context = {
    ...prepared.context,
    packet: JSON.stringify({
      intent: request.intent,
      habits: prepared.habits,
      instructions: request.overrides?.instructions,
      goalsAndDecisions: spec.blocks.filter((b) => b.kind === "decision" || b.kind === "goal"),
      slice: task,
    }),
    arena: {
      checkout,
      participants: prepared.participants,
      stamps: {},
      approvals: {},
      requireDiversity: prepared.requireDiversity,
      allowedPaths: task?.allowedPaths ?? [],
      gateTemplate: request.overrides?.gate ?? {
        executable: "git",
        args: ["diff", "--check", "{baseSha}", "HEAD", "--"],
      },
    },
  };
  const wave: Race = {
    id: "wave-" + state.id,
    kind: "arena",
    specId: spec.id,
    parentThreadId: spec.ownerThreadId,
    intent: request.intent,
    input: { ...freeze(spec, task ? [task] : []), target: target ?? { kind: "spec" } },
    status: "running",
    budget: request.overrides?.budget ?? { maxAttempts: 12, maxRounds: 1, timeoutMs: 600000 },
    revision: 1,
    round: 1,
    createdAt: at,
    updatedAt: at,
    waitReasons: [],
    publishOutcome: "none",
    diversityUnverified: !prepared.verified,
    arena: {
      baseSha: checkout.baseHeadSha,
      ...(frozenInputSha ? { frozenInputSha } : {}),
      participants: entries(prepared, context.arena, frozenInputSha ?? checkout.baseHeadSha),
      candidates: [],
    },
  };
  const scope = { env, state, wave, context, location };
  if (!context.human)
    return {
      wave: { ...wave, status: "waiting", waitReasons: ["approval"] },
      context,
      action: action(scope, "request_capability"),
    };
  return launch(scope);
}

function settle(
  scope: Scope,
  attempts: readonly Attempt[],
  artifact?: Transition["artifact"],
): Transition {
  const { wave, state, context } = scope;
  const changes = { context, attempts, ...(artifact ? { artifact } : {}) };
  const remaining = [
    ...state.attempts.filter((a) => !attempts.some((next) => next.id === a.id)),
    ...attempts,
  ];
  const actions = wave.arena.participants.flatMap((p) => {
    if (
      p.gate.status !== "approval" ||
      remaining.some((a) => active(a) && a.slotId === gateSlot(p))
    )
      return [];
    const id = state.actions.find(
      (a) => a.waveId === wave.id && a.kind === "execute_gate" && a.candidateId === p.candidateId,
    )?.actionId;
    return [action(scope, "execute_gate", p, id)];
  });
  if (remaining.some(active))
    return {
      ...changes,
      wave: { ...wave, status: "running", waitReasons: [] },
      waveActions: actions,
    };
  if (actions.length)
    return {
      ...changes,
      wave: { ...wave, status: "waiting", waitReasons: ["approval"] },
      waveActions: actions,
    };
  const passed = wave.arena.participants.filter(
    (p) => eligible(wave, p) && p.candidateId !== wave.arena.publishedId,
  );
  return {
    ...changes,
    wave: {
      ...wave,
      status: "waiting",
      waitReasons: [passed.length ? "user_decision" : "worker_input"],
    },
    waveActions: passed.map((p) => action(scope, "choose_candidate", p)),
  };
}

function approveGate(scope: Scope, p: Entry) {
  const next = gateJob(scope, p);
  const cwd = next.worktreePath!;
  const command = p.gate.command;
  const digest = gateDigest(
    verificationRequest(candidate(scope.wave.arena, p.candidateId), cwd, command),
  );
  return update(scope.wave, {
    ...p,
    gate: { status: "approval", command, cwd, sha: next.baseSha!, digest },
  });
}
export function authorize(
  env: EnvironmentId,
  state: State,
  input: WorkbenchResolveActionInput,
  location: Location,
  overrides?: { prepared: Prepared; checkout: FrozenCheckout; frozenInputSha?: string | undefined },
): Transition {
  const scope = current(env, state, location);
  const { wave, context } = scope;
  const a = state.actions.find(
    (item) => item.actionId === input.actionId && item.waveId === wave.id,
  );
  if (
    !a ||
    a.waveId !== input.waveId ||
    a.digest !== input.digest ||
    a.kind !== input.kind ||
    a.candidateId !== input.candidateId
  )
    throw refused("Invalid Arena approval.");
  const p = check(scope, a);
  if (input.decision === "reject") {
    if (a.kind === "execute_gate" && p)
      return settle(
        { ...scope, wave: update(wave, { ...p, gate: { ...p.gate, status: "failed" } }) },
        [],
      );
    return cancel(scope);
  }
  const resumed: Race = { ...wave, status: "running", waitReasons: [] };
  if (a.kind === "request_capability") {
    if (!overrides) throw refused("Arena must be approved against the current checkout.");
    const { prepared, checkout, frozenInputSha } = overrides;
    const plan = { ...context.arena, participants: prepared.participants, checkout };
    if (
      prepared.context.cwd !== context.cwd ||
      checkout.canonicalRepoRoot !== context.arena.checkout.canonicalRepoRoot ||
      checkout.parentCheckoutPath !== context.arena.checkout.parentCheckoutPath ||
      checkout.branch !== context.arena.checkout.branch ||
      checkout.baseHeadSha !== context.arena.checkout.baseHeadSha ||
      (context.arena.requireDiversity && !prepared.verified)
    )
      throw refused("Arena request changed.");
    return launch({
      ...scope,
      context: {
        ...context,
        arena: plan,
        grant: {
          ...context.grant,
          ...intersectLimits(context.grant, prepared.context.grant, undefined),
        },
      },
      wave: {
        ...resumed,
        diversityUnverified: !prepared.verified,
        arena: {
          ...wave.arena,
          baseSha: checkout.baseHeadSha,
          ...(frozenInputSha ? { frozenInputSha } : {}),
          participants: entries(prepared, plan, frozenInputSha ?? checkout.baseHeadSha),
        },
      },
    });
  }
  if (!p) throw refused("Missing Arena participant.");
  const gate = a.kind === "execute_gate";
  if (
    !gate &&
    (!(a.kind === "choose_candidate" || a.kind === "publish_checkout") ||
      !eligible(wave, p) ||
      p.candidateId === wave.arena.publishedId)
  )
    throw refused("Candidate has not passed its gate.");
  const attempt = gate
    ? gateJob(scope, p)
    : { ...job(wave, "publish", state.attempts, location), candidateId: p.candidateId! };
  if (gate && (p.gate.status !== "approval" || attempt.worktreePath !== p.gate.cwd))
    throw refused("Gate workspace changed.");
  const plan = { ...context.arena, approvals: { ...context.arena.approvals, [attempt.id]: a } };
  const next = { ...scope, context: { ...context, arena: plan }, wave: resumed };
  if (gate) return settle(next, [attempt]);
  const dispose = !wave.arena.winnerId;
  return {
    wave: { ...resumed, arena: { ...resumed.arena, winnerId: p.candidateId! } },
    context: next.context,
    waveActions: [],
    attempts: [dispose ? job(wave, "dispose", state.attempts, location) : attempt],
  };
}

export function claim(
  env: EnvironmentId,
  state: State,
  attempt: Attempt,
  location: Location,
): Transition {
  const scope = current(env, state, location);
  const { wave, context } = scope;
  const { [attempt.id]: approval, ...approvals } = context.arena.approvals;
  const p = check(scope, approval);
  if (!p || !approval || p.candidateId !== attempt.candidateId)
    throw refused("Candidate approval changed.");
  if (
    attempt.stage === "gate" &&
    approval.kind === "execute_gate" &&
    attempt.worktreePath === p.gate.cwd
  )
    return {
      wave: update(wave, { ...p, gate: { ...p.gate, status: "running" } }),
      context: { ...context, arena: { ...context.arena, approvals } },
    };
  if (
    attempt.stage !== "publish" ||
    (approval.kind !== "choose_candidate" && approval.kind !== "publish_checkout") ||
    !eligible(wave, p) ||
    p.candidateId !== wave.arena.winnerId
  )
    throw refused("Publication approval changed.");
  return {
    wave,
    context: { ...context, arena: { ...context.arena, approvals, publishIntent: p.gate.sha! } },
  };
}

export function progress(
  state: State,
  id: string,
  artifactId: string,
  outputBytes: number,
): Transition {
  const wave = state.wave!;
  const attempt = state.attempts.find((a) => a.id === id && a.status === "running");
  const p = wave.arena!.participants.find((p) => p.candidateId === attempt?.candidateId);
  if (!attempt || !p || p.gate.status !== "running") throw refused("Gate cancelled.");
  return {
    wave: update(
      { ...wave, arena: wave.arena!, revision: wave.revision + 1, updatedAt: state.at },
      { ...p, gate: { ...p.gate, artifactId, outputBytes } },
    ),
  };
}

export function finish(
  env: EnvironmentId,
  state: State,
  id: string,
  result: Finish | { kind: "frozen" },
  location: Location,
): Transition | null {
  const attempt = state.attempts.find((a) => a.id === id && active(a));
  if (!attempt) return null;
  const scope = current(env, state, location);
  const { wave, context } = scope;
  const { arena } = wave;
  const failed = result.kind === "failed" || result.kind === "unknown";
  const done: Attempt = {
    ...attempt,
    status: failed ? "failed" : "succeeded",
    completedAt: state.at,
    ...(failed ? { error: result.error } : {}),
  };
  if (result.kind === "disposed") {
    if (context.arena.retiring) {
      return {
        wave: {
          ...wave,
          status: "cancelled",
          completedAt: state.at,
          waitReasons: result.paths.length ? ["cleanup_pending"] : [],
          arena: { ...arena, cleanupPending: result.paths },
        },
        attempts: [done],
        context: { ...context, arena: { ...context.arena, released: !result.paths.length } },
      };
    }
    const publishing =
      wave.status === "running" && arena.winnerId && Object.keys(context.arena.approvals).length;
    return {
      wave: {
        ...wave,
        arena: { ...arena, cleanupPending: result.paths },
        waitReasons: result.paths.length
          ? [...wave.waitReasons.filter((r) => r !== "cleanup_pending"), "cleanup_pending"]
          : wave.waitReasons.filter((r) => r !== "cleanup_pending"),
      },
      attempts: [
        done,
        ...(publishing
          ? [{ ...job(wave, "publish", state.attempts, location), candidateId: arena.winnerId! }]
          : []),
      ],
    };
  }
  if (attempt.stage === "publish") {
    const { publishIntent: _intent, ...plan } = context.arena;
    const published = result.kind === "publish" && result.status === "published";
    const keptDirty =
      result.kind === "publish" &&
      result.status === "patch_kept" &&
      Boolean(arena.frozenInputSha && arena.frozenInputSha !== arena.baseSha);
    const settled = published || keptDirty;
    const busy = result.kind === "publish" && result.status === "parent_busy";
    const { error: _error, ...rest } = arena;
    const updated: ArenaState = published
      ? { ...rest, publishedId: arena.winnerId! }
      : { ...rest, ...(failed ? { error: result.error } : {}) };
    return {
      wave: {
        ...wave,
        arena: updated,
        status: settled ? "succeeded" : "waiting",
        waitReasons: [
          ...(settled ? [] : busy ? ["parent_busy" as const] : ["parent_changed" as const]),
          ...(arena.cleanupPending?.length ? ["cleanup_pending" as const] : []),
        ],
        publishOutcome: published ? "published" : busy ? "none" : "patch_kept",
        ...(settled ? { completedAt: state.at } : {}),
      },
      context: { ...context, arena: { ...plan, approvals: {} } },
      attempts: plan.retiring ? [done, job(wave, "dispose", state.attempts, location)] : [done],
    };
  }
  if (attempt.stage === "freeze") {
    if (failed)
      return {
        wave: {
          ...wave,
          arena: { ...arena, error: result.error },
          status: "waiting",
          waitReasons: ["worker_input"],
        },
        attempts: [done],
      };
    return { wave, attempts: [done, ...arena.participants.map((_, i) => worker(scope, i))] };
  }
  const p = arena.participants.find(
    (p) => p.slotId === attempt.slotId || gateSlot(p) === attempt.slotId,
  );
  if (!p) throw invalid("Unknown participant.");
  if ("stamp" in result && attempt.worktreePath)
    scope.context = {
      ...context,
      arena: {
        ...context.arena,
        stamps: { ...context.arena.stamps, [attempt.worktreePath]: result.stamp },
      },
    };
  if (result.kind === "sealed") {
    const { candidate: c, body, summary } = result;
    const entry = { ...p, candidateId: c.id, ...(summary ? { summary } : {}) };
    scope.wave = { ...wave, arena: { ...arena, candidates: [...arena.candidates, c] } };
    scope.wave = approveGate(scope, entry);
    return settle(scope, [{ ...done, candidateId: c.id }], {
      kind: "candidate_diff",
      id: c.patchArtifactId!,
      body,
    });
  }
  if (attempt.stage === "gate") {
    const gate: Entry["gate"] =
      result.kind === "gate"
        ? {
            ...p.gate,
            status: result.exitCode === 0 ? "passed" : "failed",
            exitCode: result.exitCode,
            artifactId: result.artifactId,
            outputBytes: result.outputBytes,
          }
        : { ...p.gate, status: result.kind === "unknown" ? "unknown" : "failed" };
    const updated = update(wave, { ...p, gate });
    scope.wave = {
      ...updated,
      arena: {
        ...updated.arena,
        candidates: arena.candidates.map((c) =>
          c.id === p.candidateId ? { ...c, gateSummary: gate.status } : c,
        ),
      },
    };
    return settle(scope, [{ ...done, ...(gate.artifactId ? { resultRef: gate.artifactId } : {}) }]);
  }
  return settle(scope, [done]);
}

export function retire(state: State, location: Location): Transition | null {
  const plan = state.context?.arena;
  if (!plan || !state.wave || plan.released) return null;
  const wave = { ...state.wave, revision: state.wave.revision + 1, updatedAt: state.at };
  const context = { ...state.context!, arena: { ...plan, retiring: true } };
  if (plan.publishIntent) return { wave, context };
  return {
    wave: { ...wave, status: "cancelled", completedAt: state.at, waitReasons: [] },
    context,
    waveActions: [],
    attempts: [
      ...state.attempts
        .filter(active)
        .map((a) => ({ ...a, status: "cancelled" as const, completedAt: state.at })),
      job(wave, "dispose", state.attempts, location),
    ],
  };
}

function cancel({ state, wave, location, context }: Scope): Transition {
  if (
    context.arena.publishIntent ||
    state.attempts.some((a) => active(a) && (a.stage === "publish" || a.stage === "dispose"))
  )
    throw invalid("Publication or cleanup in progress.");
  const published = wave.arena.publishedId;
  return {
    wave: {
      ...wave,
      status: published ? "succeeded" : "cancelled",
      completedAt: state.at,
      ...(published
        ? { publishOutcome: "published", arena: { ...wave.arena, winnerId: published } }
        : {}),
      waitReasons: wave.arena.cleanupPending?.length ? ["cleanup_pending"] : [],
    },
    waveActions: [],
    attempts: [
      ...state.attempts
        .filter(active)
        .map((a) => ({ ...a, status: "cancelled" as const, completedAt: state.at })),
      ...(published ? [] : [job(wave, "dispose", state.attempts, location)]),
    ],
  };
}
export function control(
  env: EnvironmentId,
  state: State,
  input: WorkbenchControlInput,
  limit: DispatchModes,
  human: boolean,
  location: Location,
): Transition {
  const scope = current(env, state, location);
  const { wave, context } = scope;
  if (wave.revision - 1 !== input.expectedRevision)
    throw new WorkbenchRpcError({ code: "revision_conflict", message: "Arena changed." });
  if (
    input.command === "cleanup" &&
    human &&
    wave.arena.cleanupPending?.length &&
    !state.attempts.some(active)
  )
    return { wave, attempts: [job(wave, "dispose", state.attempts, location)] };
  if (input.command === "cancel" && !input.slotId && !wave.completedAt) return cancel(scope);
  if (
    !human ||
    wave.status === "cancelled" ||
    context.arena.publishIntent ||
    wave.waitReasons.includes("input_changed") ||
    state.actions.some((a) => a.waveId === wave.id && a.kind === "request_capability")
  )
    throw refused("Arena cannot be restarted here.");
  const grant = { ...context.grant, ...intersectLimits(context.grant, limit, undefined) };
  if (grant.interactionMode === "plan") throw refused("Arena requires an editing session.");
  scope.context = { ...context, grant };
  const currentChoice = wave.arena.publishedId ?? wave.arena.winnerId;
  if (
    input.command === "rechoose" &&
    currentChoice &&
    !state.attempts.some(active) &&
    wave.arena.participants.some((p) => eligible(wave, p) && p.candidateId !== currentChoice)
  ) {
    const { completedAt: _completed, ...rest } = wave;
    const { winnerId: _winner, ...arenaRest } = rest.arena;
    scope.wave = {
      ...rest,
      ...(wave.arena.publishedId ? {} : { publishOutcome: "none" as const }),
      arena: wave.arena.publishedId
        ? { ...arenaRest, winnerId: wave.arena.publishedId }
        : arenaRest,
    };
    return settle(scope, []);
  }
  if (wave.arena.winnerId) {
    const p = wave.arena.participants.find((p) => p.candidateId === wave.arena.winnerId);
    if (
      input.command !== "retry" ||
      wave.completedAt ||
      !p ||
      !eligible(wave, p) ||
      state.attempts.some(active) ||
      p.candidateId === wave.arena.publishedId
    )
      throw invalid("No publication to retry.");
    return {
      wave: { ...wave, waitReasons: ["approval"] },
      context: scope.context,
      waveActions: [action(scope, "publish_checkout", p)],
    };
  }
  const index = wave.arena.participants.findIndex((p) => p.slotId === input.slotId);
  const p = wave.arena.participants[index];
  if (!p) throw invalid("Choose an Arena participant.");
  const latest = state.attempts.findLast((a) => a.slotId === p.slotId || a.slotId === gateSlot(p));
  if (input.command === "cancel" && latest && active(latest)) {
    if (latest.stage === "gate")
      scope.wave = update(wave, { ...p, gate: { ...p.gate, status: "unknown" } });
    return settle(scope, [{ ...latest, status: "cancelled", completedAt: state.at }]);
  }
  if (
    input.command !== "retry" ||
    !latest ||
    active(latest) ||
    eligible(wave, p) ||
    p.gate.status === "approval"
  )
    throw invalid("No failed participant to retry.");
  if (p.candidateId) {
    scope.wave = approveGate(scope, p);
    return settle(scope, []);
  }
  if (state.attempts.filter((a) => a.childThreadId).length >= wave.budget.maxAttempts)
    throw new WorkbenchRpcError({
      code: "budget_exhausted",
      message: "Arena attempt budget exhausted.",
    });
  return settle(scope, [worker(scope, index)]);
}
