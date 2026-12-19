import {
  ThreadId,
  WorkbenchRpcError,
  type Attempt,
  type BuildSlice,
  type BuildGate,
  type BuildState,
  type Candidate,
  type EnvironmentId,
  type FrozenInput,
  type PendingAction,
  type Spec,
  type Wave,
  type WorkbenchStartWaveInput,
  type WorkbenchResolveActionInput,
  type WorkbenchControlInput,
  type AuditFinding,
  type TeamIntegrationState,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { gateDigest } from "../team/TeamGateRunner.ts";
import { verificationRequest, type WorkspaceStamp } from "../team/TeamWorkspaces.ts";
import type { FrozenCheckout } from "../team/TeamGitSnapshot.ts";
import {
  canonicalDigest,
  type BuildPlan,
  type WaveContext,
  type State,
  type Transition,
} from "./WorkbenchStore.ts";
import { intersectLimits, invalid, refused } from "./WorkbenchWorkers.ts";
import type { DispatchModes } from "../orchestration-v2/DispatchModeLimit.ts";

const originalRequest = Schema.decodeSync(
  Schema.fromJsonString(
    Schema.Struct({
      intent: Schema.String,
      habits: Schema.optionalKey(Schema.String),
      instructions: Schema.optionalKey(Schema.String),
    }),
  ),
);
type Stage = NonNullable<Attempt["stage"]>;
type Participant = BuildPlan["reviewer"];
type Location = (waveId: string, id: string) => string;
type BuildWave = Wave & { build: BuildState };
type Context = WaveContext & { build: BuildPlan };
const active = (a: Attempt) =>
  a.status === "queued" || a.status === "running" || a.status === "waiting";
const shaOf = (c: Candidate) => c.repositories[0]!.sealedSha;
export function finalCandidate(build: BuildState) {
  const c = build.candidates.find((c) => c.id === build.candidateId);
  if (!c) throw invalid("Missing sealed candidate.");
  return c;
}
export function selectSlices(spec: Spec | null, request: WorkbenchStartWaveInput) {
  const target = request.target;
  const blocks = spec?.blocks.filter((b) => b.kind === "slice") ?? [];
  const manual = request.overrides?.slices;
  if (target && manual) {
    for (const slice of manual) {
      const block = blocks.find((b) => b.blockId === slice.id);
      if (
        !block ||
        block.content.title !== slice.title ||
        block.content.task !== slice.task ||
        canonicalDigest(block.content.dependsOn) !== canonicalDigest(slice.dependsOn) ||
        canonicalDigest(block.content.allowedPaths ?? []) !==
          canonicalDigest(slice.allowedPaths ?? [])
      )
        throw invalid("Slices have changed. Review the current spec.");
    }
  }
  const all: readonly BuildSlice[] =
    manual ??
    (target && blocks.length
      ? blocks.map(({ blockId, content: { title, task, dependsOn, allowedPaths } }) => ({
          id: blockId,
          title,
          task,
          dependsOn,
          ...(allowedPaths ? { allowedPaths } : {}),
        }))
      : [
          {
            id: "task",
            title: request.intent.slice(0, 240).trim(),
            task: request.intent,
            dependsOn: [],
          },
        ]);
  return orderSlices(all, target?.kind === "block" ? target.blockId : undefined);
}
function orderSlices(all: readonly BuildSlice[], blockId?: string) {
  if (!all.length || all.length > 32 || new Set(all.map((s) => s.id)).size !== all.length)
    throw invalid("Choose 1–32 distinct slices.");
  const ordered: BuildSlice[] = [];
  const visiting = new Set<string>();
  const visit = (id: string) => {
    if (ordered.some((s) => s.id === id)) return;
    const s = all.find((s) => s.id === id);
    if (!s || visiting.has(id) || new Set(s.dependsOn).size !== s.dependsOn.length)
      throw invalid("Missing, duplicate or cyclic slice dependency.");
    visiting.add(id);
    for (const dep of s.dependsOn) visit(dep);
    ordered.push(s);
  };
  if (blockId) visit(blockId);
  else for (const s of all) visit(s.id);
  return ordered;
}
export function freeze(spec: Spec, slices: readonly BuildSlice[]): FrozenInput {
  const blocks = spec.blocks.filter(
    (b) =>
      b.kind === "decision" ||
      b.kind === "goal" ||
      (b.kind === "slice" && slices.some((s) => s.id === b.blockId)),
  );
  return {
    specRevision: spec.specRevision,
    blockVersions: Object.fromEntries(blocks.map((b) => [b.blockId, b.blockVersion])),
    reads: blocks.map((b) => b.blockId),
    sourceRefs: [],
    artifactIds: [],
    target: { kind: "spec" },
  };
}
function buildAction(
  env: EnvironmentId,
  spec: Spec,
  wave: BuildWave,
  context: Context,
  kind: PendingAction["kind"],
  id: string,
): PendingAction {
  const { build } = wave;
  const { checkout, slices, participants, reviewer, findings, gateTemplate } = context.build;
  const digest = canonicalDigest({
    env,
    kind,
    id,
    projectId: spec.projectId,
    thread: wave.parentThreadId,
    wave: wave.id,
    input: wave.input,
    checkout,
    slices,
    participants,
    reviewer,
    findings,
    gateTemplate,
    grant: context.grant,
    packet: context.packet,
    skills: context.skills,
    cwd: context.cwd,
    build,
  });
  return { kind, waveId: wave.id, actionId: id, digest };
}
const waiting = (wave: BuildWave, reason: Wave["waitReasons"][number]): BuildWave => ({
  ...wave,
  status: "waiting",
  waitReasons: [reason],
});
const next = (state: State): BuildWave => {
  if (!state.wave?.build || !state.context?.build) throw invalid("Unknown build.");
  return {
    ...state.wave,
    build: state.wave.build,
    revision: state.wave.revision + 1,
    updatedAt: state.at,
  };
};
export function job(
  wave: Wave,
  stage: Stage,
  attempts: readonly Attempt[],
  location: Location,
  options: {
    participant?: Participant;
    slot?: string;
    baseSha?: string;
    input?: FrozenInput;
    cwd?: string;
  } = {},
): Attempt {
  const slotId = options.slot ?? "@" + stage;
  const generation =
    1 + Math.max(0, ...attempts.filter((a) => a.slotId === slotId).map((a) => a.generation));
  const id = wave.id + "-" + stage + "-" + canonicalDigest(slotId).slice(0, 16) + "-" + generation;
  const cwd = options.cwd ?? (options.baseSha ? location(wave.id, id) : undefined);
  return {
    id,
    stage,
    slotId,
    generation,
    waveId: wave.id,
    round: wave.round,
    input: options.input ?? wave.input,
    status: "queued",
    readOnly: "no_tools",
    ...(options.participant
      ? { ...options.participant, childThreadId: ThreadId.make("workbench/" + id) }
      : {}),
    ...(options.baseSha ? { baseSha: options.baseSha } : {}),
    ...(cwd ? { worktreePath: cwd } : {}),
  };
}
function launchSlices(
  wave: BuildWave,
  context: Context,
  spec: Spec,
  attempts: readonly Attempt[],
  location: Location,
) {
  const plan = context.build;
  const latest = (id: string) => attempts.findLast((a) => a.stage === "slice" && a.slotId === id);
  return plan.slices.flatMap((s, i) => {
    if (plan.staleSlices?.includes(s.id)) return [];
    const prior = latest(s.id);
    if (prior && !["failed", "stale"].includes(prior.status)) return [];
    if (s.dependsOn.length > 1) return [];
    if (!s.dependsOn.every((d) => latest(d)?.status === "succeeded")) return [];
    const dependency =
      s.dependsOn.length === 1
        ? wave.build.candidates.find((c) => c.id === latest(s.dependsOn[0]!)?.candidateId)
        : undefined;
    return [
      job(wave, "slice", attempts, location, {
        participant: plan.participants[i]!,
        slot: s.id,
        baseSha: dependency ? shaOf(dependency) : plan.checkout.baseHeadSha,
        input: freeze(spec, [s]),
      }),
    ];
  });
}
// A join is itself an isolated composition. Reuse this scheduler on retries
// so a changed join can start even when none of its prerequisites changed.
function combine(
  wave: BuildWave,
  context: Context,
  attempts: readonly Attempt[],
  location: Location,
): Transition {
  const plan = context.build;
  const latest = new Map(attempts.filter((a) => a.stage === "slice").map((a) => [a.slotId, a]));
  const succeeded = (id: string) => latest.get(id)?.status === "succeeded";
  const dependent = plan.slices.find(
    (s) => s.dependsOn.length > 1 && !succeeded(s.id) && s.dependsOn.every(succeeded),
  );
  if (!dependent && !plan.slices.every((s) => succeeded(s.id)))
    throw invalid("Unresolved slice dependencies.");
  // Each dependent inherits its prerequisites' commits, so only the leaves
  // need to be merged into the final worktree.
  const ids = plan.slices
    .filter((s) =>
      dependent
        ? dependent.dependsOn.includes(s.id)
        : !plan.slices.some((other) => other.dependsOn.includes(s.id)),
    )
    .map((s) => latest.get(s.id)!.candidateId!);
  const compose = job(wave, "compose", attempts, location, {
    baseSha: plan.checkout.baseHeadSha,
  });
  return {
    wave,
    context: {
      ...context,
      build: {
        ...plan,
        composition: {
          id: compose.id,
          index: 0,
          ids,
          ...(dependent ? { forSlice: dependent.id } : {}),
        },
      },
    },
    attempts: [compose],
  };
}
export const gateCommand = (gate: BuildGate, baseSha: string) => ({
  executable: gate.executable,
  args: gate.args.map((arg) => (arg === "{baseSha}" ? baseSha : arg)),
});
export function startBuild(
  env: EnvironmentId,
  state: State,
  request: WorkbenchStartWaveInput,
  prepared: {
    participants: readonly Participant[];
    reviewer: Participant;
    context: WaveContext;
    habits?: string | undefined;
  },
  checkout: FrozenCheckout,
  slices: readonly BuildSlice[],
  location: Location,
): Transition {
  const { at, spec } = state;
  if (canonicalDigest(selectSlices(spec, request)) !== canonicalDigest(slices))
    throw invalid("Slices have changed. Review the current spec.");
  const { participants, reviewer } = prepared;
  const budget = request.overrides?.budget ?? { maxAttempts: 64, maxRounds: 3, timeoutMs: 600000 };
  if (slices.some((s) => s.id.startsWith("@")) || slices.length + 1 > budget.maxAttempts)
    throw invalid("Invalid slice ID or insufficient attempt budget.");
  const input = freeze(spec, slices);
  const gateTemplate = request.overrides?.gate ?? {
    executable: "git",
    args: ["diff", "--check", "{baseSha}", "HEAD", "--"],
  };
  const context: Context = {
    ...prepared.context,
    packet: JSON.stringify({
      intent: request.intent,
      habits: prepared.habits,
      instructions: request.overrides?.instructions,
      goalsAndDecisions: spec.blocks.filter((b) => b.kind === "decision" || b.kind === "goal"),
    }),
    build: {
      checkout,
      slices,
      gateTemplate,
      participants,
      reviewer,
      stamps: {},
      findings: [],
      fingerprints: [],
    },
  };
  const wave: BuildWave = {
    id: "wave-" + state.id,
    specId: spec.id,
    parentThreadId: spec.ownerThreadId,
    kind: "build",
    intent: request.intent,
    input,
    budget,
    status: "running",
    revision: 1,
    round: 1,
    createdAt: at,
    updatedAt: at,
    waitReasons: [],
    publishOutcome: "none",
    build: {
      slices: slices.map(({ id, title, dependsOn }, i) => ({
        id,
        title,
        dependsOn,
        model: participants[i]!.model,
      })),
      challenge: reviewer.model,
      candidates: [],
      gate: {
        command: gateCommand(gateTemplate, checkout.baseHeadSha),
        status: "pending",
      },
      fixRound: 0,
      maxAutoFixRounds: Math.min(budget.maxRounds - 1, request.overrides?.maxAutoFixRounds ?? 2),
    },
  };
  if (!context.human)
    return {
      wave: waiting(wave, "approval"),
      context,
      action: buildAction(env, spec, wave, context, "request_capability", "action-" + state.id),
    };
  return { wave, context, attempts: launchSlices(wave, context, spec, [], location) };
}
function requestGate(
  env: EnvironmentId,
  state: State,
  wave: BuildWave,
  context: Context,
  location: Location,
  candidate: Candidate,
): Transition {
  const sha = shaOf(candidate);
  const cwd = job(wave, "gate", state.attempts, location, { baseSha: sha }).worktreePath!;
  const { audit: _audit, conflict: _conflict, error: _error, ...build } = wave.build;
  const command = context.build.gateTemplate
    ? gateCommand(context.build.gateTemplate, context.build.checkout.baseHeadSha)
    : build.gate.command;
  const digest = gateDigest(verificationRequest(candidate, cwd, command));
  const updated = waiting(
    {
      ...wave,
      publishOutcome: "none",
      build: {
        ...build,
        candidateId: candidate.id,
        gate: { command, status: "approval", sha, cwd, digest },
      },
    },
    "approval",
  );
  return {
    wave: updated,
    context,
    action: buildAction(env, state.spec, updated, context, "execute_gate", "action-" + state.id),
  };
}
function ready(wave: BuildWave) {
  const { gate, audit } = wave.build;
  const sha = shaOf(finalCandidate(wave.build));
  return (
    gate.status === "passed" &&
    gate.exitCode === 0 &&
    gate.sha === sha &&
    audit?.sha === sha &&
    (audit.blocking === 0 || audit.waived)
  );
}
function requestPublish(
  env: EnvironmentId,
  state: State,
  wave: BuildWave,
  context: Context,
): Transition {
  if (!ready(wave)) throw refused("The current candidate has not passed verification.");
  return {
    wave: waiting(wave, "approval"),
    context,
    action: buildAction(env, state.spec, wave, context, "publish_checkout", "action-" + state.id),
  };
}
export function authorize(
  env: EnvironmentId,
  state: State,
  input: WorkbenchResolveActionInput,
  location: Location,
): Transition {
  const wave = next(state);
  const context = state.context as Context;
  const action = state.actions.find((a) => a.waveId === wave.id && a.actionId === input.actionId);
  if (
    !action ||
    action.kind !== input.kind ||
    action.digest !== input.digest ||
    buildAction(env, state.spec, wave, context, action.kind, action.actionId).digest !==
      action.digest
  )
    throw refused("Expired build approval.");
  const removeAction = action.actionId;
  if (input.decision === "reject") return { ...cancel(state, wave, location), removeAction };
  const resumed: BuildWave = { ...wave, status: "running", waitReasons: [] };
  if (action.kind === "request_capability")
    return {
      wave: resumed,
      removeAction,
      attempts: launchSlices(resumed, context, state.spec, state.attempts, location),
    };
  if (action.kind === "resolve_decision" && wave.build.audit?.blocking) {
    const build = { ...wave.build, audit: { ...wave.build.audit, waived: true } };
    return { ...requestPublish(env, state, { ...wave, build }, context), removeAction };
  }
  if (action.kind !== "execute_gate" && action.kind !== "publish_checkout")
    throw refused("Invalid build approval.");
  const gate = action.kind === "execute_gate";
  if (!gate && !ready(wave)) throw refused("The current candidate has not passed verification.");
  const attempt = job(
    wave,
    gate ? "gate" : "publish",
    state.attempts,
    location,
    gate ? { baseSha: shaOf(finalCandidate(wave.build)) } : {},
  );
  if (gate && attempt.worktreePath !== wave.build.gate.cwd)
    throw refused("Gate workspace changed.");
  return {
    wave: resumed,
    removeAction,
    context: { ...context, build: { ...context.build, approval: action } },
    attempts: [attempt],
  };
}
export function checkApproval(
  env: EnvironmentId,
  state: State,
  kind: "execute_gate" | "publish_checkout",
) {
  const wave = next(state);
  const context = state.context as Context;
  const action = context.build.approval;
  if (
    !action ||
    action.kind !== kind ||
    action.digest !== buildAction(env, state.spec, wave, context, kind, action.actionId).digest ||
    (kind === "publish_checkout" && !ready(wave))
  )
    throw refused("Approval is no longer valid.");
  const { approval: _approval, ...plan } = context.build;
  return {
    wave,
    context: {
      ...context,
      build:
        kind === "publish_checkout"
          ? { ...plan, publishIntent: shaOf(finalCandidate(wave.build)) }
          : plan,
    },
  };
}
export type Finish =
  | { kind: "sealed"; candidate: Candidate; body: string; stamp: WorkspaceStamp; summary?: string }
  | { kind: "conflict" | "progress"; integration: TeamIntegrationState; index: number }
  | { kind: "resolved" }
  | {
      kind: "gate";
      exitCode: number;
      artifactId: string;
      outputBytes: number;
      stamp: WorkspaceStamp;
    }
  | { kind: "audit"; value: { readonly findings: readonly AuditFinding[] }; stamp: WorkspaceStamp }
  | {
      kind: "publish";
      status: "parent_busy" | "parent_changed" | "patch_kept" | "published";
      checkout?: FrozenCheckout;
    }
  | { kind: "disposed"; paths: readonly string[] }
  | { kind: "failed" | "unknown"; error: string };

export function finish(
  env: EnvironmentId,
  state: State,
  id: string,
  result: Finish,
  location: Location,
): Transition | null {
  let wave = next(state);
  let context = state.context as Context;
  const attempt = state.attempts.find((a) => a.id === id && active(a));
  if (!attempt) return null;
  const done: Attempt = {
    ...attempt,
    status: "succeeded",
    completedAt: state.at,
    ...(result.kind === "gate" ? { resultRef: result.artifactId } : {}),
  };
  const withDone = (transition: Transition): Transition => ({
    ...transition,
    attempts: [done, ...(transition.attempts ?? [])],
  });
  const plan = context.build;
  const build = wave.build;
  const remaining = state.attempts.filter((a) => a.id !== id && active(a));
  if ("stamp" in result && attempt.worktreePath)
    context = {
      ...context,
      build: { ...plan, stamps: { ...plan.stamps, [attempt.worktreePath]: result.stamp } },
    };
  if (result.kind === "failed" || result.kind === "unknown") {
    const gate = attempt.stage === "gate" ? { ...build.gate, status: result.kind } : build.gate;
    const updated = { ...wave, build: { ...build, gate, error: result.error } };
    const failed: Attempt = {
      ...done,
      status: "failed",
      error: result.error,
      ...(attempt.stage === "gate" && gate.artifactId ? { resultRef: gate.artifactId } : {}),
    };
    return {
      attempts: [failed],
      wave: remaining.length
        ? updated
        : waiting(
            updated,
            wave.waitReasons.includes("input_changed")
              ? "input_changed"
              : build.conflict
                ? "merge_conflict"
                : "worker_input",
          ),
    };
  }
  if (result.kind === "disposed")
    return withDone({
      wave: {
        ...wave,
        waitReasons: result.paths.length ? ["cleanup_pending"] : [],
        build: { ...build, cleanupPending: result.paths },
      },
    });
  if (result.kind === "gate") {
    const { exitCode, outputBytes, artifactId } = result;
    wave = {
      ...wave,
      build: {
        ...build,
        gate: {
          ...build.gate,
          status: exitCode === 0 ? "passed" : "failed",
          exitCode,
          artifactId,
          outputBytes,
        },
      },
    };
    if (exitCode !== 0) return withDone({ wave: waiting(wave, "worker_input"), context });
    return withDone({
      wave,
      context,
      attempts: [
        job(wave, "audit", state.attempts, location, {
          participant: plan.reviewer,
          baseSha: shaOf(finalCandidate(build)),
        }),
      ],
    });
  }
  if (result.kind === "audit") {
    const blockers = result.value.findings.filter((f) => f.severity !== "p2");
    const sha = shaOf(finalCandidate(build));
    if (attempt.baseSha !== sha || build.gate.sha !== sha || build.gate.status !== "passed")
      throw refused("Audit candidate mismatch.");
    const artifact = {
      id: "audit-" + id,
      kind: "audit" as const,
      body: JSON.stringify(result.value),
    };
    const audit = { sha, blocking: blockers.length, artifactId: artifact.id };
    wave = { ...wave, build: { ...build, audit } };
    const repeated = blockers.some((f) => plan.fingerprints.includes(f.fingerprint));
    context = {
      ...context,
      build: {
        ...context.build,
        findings: result.value.findings,
        fingerprints: [...plan.fingerprints, ...blockers.map((f) => f.fingerprint)],
      },
    };
    const complete = (change: Transition): Transition => ({
      ...change,
      artifact,
      attempts: [{ ...done, resultRef: artifact.id }, ...(change.attempts ?? [])],
    });
    if (!blockers.length) return complete(requestPublish(env, state, wave, context));
    if (
      !repeated &&
      build.fixRound < build.maxAutoFixRounds &&
      state.attempts.filter((a) => a.childThreadId).length + 2 <= wave.budget.maxAttempts
    ) {
      wave = {
        ...wave,
        round: wave.round + 1,
        build: { ...wave.build, fixRound: build.fixRound + 1 },
      };
      return complete({
        wave,
        context,
        attempts: [
          job(wave, "fix", state.attempts, location, {
            baseSha: sha,
            participant: plan.participants[0]!,
          }),
        ],
      });
    }
    return complete({
      wave: waiting(wave, "user_decision"),
      context,
      action: buildAction(env, state.spec, wave, context, "resolve_decision", "action-" + state.id),
    });
  }
  if (result.kind === "publish") {
    const { publishIntent: _intent, approval: _approval, ...rest } = plan;
    context = { ...context, build: rest };
    if (result.status === "published")
      return withDone({
        wave: {
          ...wave,
          status: "succeeded",
          publishOutcome: "published",
          completedAt: state.at,
          waitReasons: [],
        },
        context,
        attempts: [job(wave, "dispose", state.attempts, location)],
      });
    if (result.status === "parent_changed" && result.checkout) {
      const candidate = finalCandidate(build);
      const compose = job(wave, "compose", state.attempts, location, {
        baseSha: result.checkout.baseHeadSha,
      });
      const { audit: _audit, candidateId: _candidate, ...other } = build;
      return withDone({
        wave: {
          ...wave,
          build: { ...other, gate: { command: build.gate.command, status: "pending" } },
        },
        context: {
          ...context,
          build: {
            ...rest,
            checkout: result.checkout,
            composition: { id: compose.id, index: 0, ids: [candidate.id] },
          },
        },
        attempts: [compose],
      });
    }
    return withDone({
      wave: waiting(
        { ...wave, publishOutcome: result.status === "parent_busy" ? "none" : "patch_kept" },
        result.status === "parent_busy" ? "parent_busy" : "parent_changed",
      ),
      context,
    });
  }
  if (result.kind === "progress" || result.kind === "conflict") {
    const { integration, index } = result;
    context = {
      ...context,
      build: { ...plan, composition: { ...plan.composition!, integration, index } },
    };
    if (result.kind === "progress")
      return { wave, context, attempts: [{ ...attempt, status: "queued" }] };
    return withDone({
      wave: waiting(
        {
          ...wave,
          publishOutcome: "conflict",
          build: {
            ...build,
            conflict: {
              files: integration.conflictedFiles,
              worktreePath: integration.worktreePath,
            },
          },
        },
        "merge_conflict",
      ),
      context,
    });
  }
  if (result.kind === "resolved")
    return withDone({
      wave,
      context,
      attempts: [
        job(wave, "compose", state.attempts, location, {
          cwd: plan.composition!.integration!.worktreePath,
        }),
      ],
    });
  if (result.kind !== "sealed") throw invalid("Unexpected build result.");
  const { candidate } = result;
  const artifact = {
    id: candidate.patchArtifactId!,
    kind: "candidate_diff" as const,
    body: result.body,
  };
  const sealed = { ...done, candidateId: candidate.id };
  wave = { ...wave, build: { ...build, candidates: [...build.candidates, candidate] } };
  const complete = (change: Transition): Transition => ({
    ...change,
    artifact,
    attempts: [sealed, ...(change.attempts ?? [])],
  });
  if (attempt.stage === "compose" && plan.composition?.forSlice) {
    const index = plan.slices.findIndex((s) => s.id === plan.composition!.forSlice);
    const slice = plan.slices[index]!;
    const { composition: _composition, ...updated } = context.build;
    const { conflict: _conflict, ...after } = wave.build;
    return complete({
      wave: { ...wave, build: after, publishOutcome: "none" },
      context: { ...context, build: updated },
      attempts: [
        job(wave, "slice", state.attempts, location, {
          participant: plan.participants[index]!,
          slot: slice.id,
          baseSha: shaOf(candidate),
          input: freeze(state.spec, [slice]),
        }),
      ],
    });
  }
  if (attempt.stage === "slice") {
    const latest = new Map(
      state.attempts.filter((a) => a.stage === "slice").map((a) => [a.slotId, a]),
    );
    latest.set(attempt.slotId, sealed);
    // Prior generations remain stale for history. Only a pending semantic
    // change can block the next generation after a human retry.
    const stale = wave.waitReasons.includes("input_changed");
    const failed = [...latest.values()].some((a) => a.status === "failed");
    const more = failed
      ? []
      : launchSlices(wave, context, state.spec, [...latest.values()], location);
    if (remaining.length || more.length) return complete({ wave, context, attempts: more });
    if (stale || failed)
      return complete({ wave: waiting(wave, stale ? "input_changed" : "worker_input"), context });
    if (plan.slices.length > 1)
      return complete(combine(wave, context, [...state.attempts, sealed], location));
  }
  return complete(requestGate(env, state, wave, context, location, candidate));
}
function cancel(state: State, wave: BuildWave, location: Location): Transition {
  const action = state.actions.find((a) => a.waveId === wave.id);
  return {
    wave: {
      ...wave,
      status: "cancelled",
      completedAt: state.at,
      waitReasons: [],
      ...(wave.build.gate.status === "running"
        ? { build: { ...wave.build, gate: { ...wave.build.gate, status: "unknown" as const } } }
        : {}),
    },
    attempts: [
      ...state.attempts
        .filter(active)
        .map((a) => ({ ...a, status: "cancelled" as const, completedAt: state.at })),
      job(wave, "dispose", state.attempts, location),
    ],
    ...(action ? { removeAction: action.actionId } : {}),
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
  let wave = next(state);
  if (wave.revision - 1 !== input.expectedRevision)
    throw new WorkbenchRpcError({ code: "revision_conflict", message: "Build changed." });
  const previous = state.context as Context;
  const context: Context = {
    ...previous,
    human: previous.human && human,
    grant: { ...previous.grant, ...intersectLimits(previous.grant, limit, undefined) },
  };
  const plan = context.build;
  if (
    input.command === "cleanup" &&
    human &&
    wave.build.cleanupPending?.length &&
    !state.attempts.some(active)
  )
    return { wave, attempts: [job(wave, "dispose", state.attempts, location)] };
  if (wave.completedAt || plan.publishIntent)
    throw invalid("Build has already finished or is publishing.");
  if (input.command === "cancel") return cancel(state, wave, location);
  if (context.grant.interactionMode === "plan") throw refused("Build requires an editing session.");
  if (
    !human ||
    wave.status !== "waiting" ||
    state.attempts.some(active) ||
    state.actions.some((a) => a.waveId === wave.id)
  )
    throw refused("Build cannot be restarted here.");
  const used = state.attempts.filter((a) => a.childThreadId).length;
  const outstanding = plan.slices.filter(
    (s) =>
      state.attempts.findLast((a) => a.stage === "slice" && a.slotId === s.id)?.status !==
      "succeeded",
  ).length;
  if (
    !readyForRetry(wave) &&
    used + outstanding + 1 + Number(input.command === "resolve_conflict") > wave.budget.maxAttempts
  )
    throw new WorkbenchRpcError({
      code: "budget_exhausted",
      message: "Build attempt budget exhausted.",
    });
  const { error: _error, ...build } = wave.build;
  wave = { ...wave, status: "running", waitReasons: [], build };
  if (
    build.conflict &&
    (input.command === "resolve_conflict" || input.command === "check_resolution")
  ) {
    const automatic = input.command === "resolve_conflict";
    return {
      wave,
      context,
      attempts: [
        job(wave, automatic ? "resolve" : "compose", state.attempts, location, {
          cwd: build.conflict.worktreePath,
          ...(automatic ? { participant: plan.participants[0]! } : {}),
        }),
      ],
    };
  }
  if (input.command !== "retry") throw invalid("Unsupported build command.");
  if (state.wave!.waitReasons.includes("input_changed")) {
    const slices = orderSlices(
      plan.slices.map((s) => {
        if (!wave.input.reads.includes(s.id)) return s;
        const block = state.spec.blocks.find((b) => b.blockId === s.id);
        if (block?.kind !== "slice")
          throw invalid("A required slice was removed. Start a new build.");
        const { allowedPaths: _oldPaths, ...prior } = s;
        return { ...prior, ...block.content };
      }),
    );
    const participants = slices.map(
      (s) => plan.participants[plan.slices.findIndex((old) => old.id === s.id)]!,
    );
    const updated = {
      ...context,
      packet: JSON.stringify({
        ...originalRequest(context.packet),
        goalsAndDecisions: state.spec.blocks.filter(
          (b) => b.kind === "goal" || b.kind === "decision",
        ),
      }),
      build: { ...plan, slices, participants, staleSlices: [] },
    };
    wave = {
      ...wave,
      input: freeze(state.spec, slices),
      build: {
        ...build,
        slices: slices.map((s, i) => ({
          id: s.id,
          model: participants[i]!.model,
          title: s.title,
          dependsOn: s.dependsOn,
        })),
      },
    };
    const attempts = launchSlices(wave, updated, state.spec, state.attempts, location);
    return attempts.length
      ? { wave, context: updated, attempts }
      : combine(wave, updated, state.attempts, location);
  }
  if (readyForRetry(wave)) return requestPublish(env, state, wave, context);
  const failed = state.attempts.at(-1)?.status === "failed" ? state.attempts.at(-1) : undefined;
  if (failed?.stage === "compose" && plan.composition) {
    return {
      wave,
      context,
      attempts: [
        job(wave, "compose", state.attempts, location, {
          cwd: location(wave.id, plan.composition.id),
        }),
      ],
    };
  }
  if (failed?.stage === "audit" || failed?.stage === "fix") {
    return {
      wave,
      context,
      attempts: [
        job(wave, failed.stage, state.attempts, location, {
          baseSha: shaOf(finalCandidate(build)),
          participant: failed.stage === "audit" ? plan.reviewer : plan.participants[0]!,
        }),
      ],
    };
  }
  if (build.candidateId)
    return requestGate(env, state, wave, context, location, finalCandidate(build));
  const attempts = launchSlices(wave, context, state.spec, state.attempts, location);
  if (!attempts.length) return combine(wave, context, state.attempts, location);
  return { wave, context, attempts };
}
const readyForRetry = (wave: BuildWave) => !!wave.build.candidateId && ready(wave);
