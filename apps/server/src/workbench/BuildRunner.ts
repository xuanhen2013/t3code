import { type Attempt, type EnvironmentId, type Wave, WorkbenchRpcError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Schema from "effect/Schema";
import * as Candidates from "../team/TeamWorkspaces.ts";
import { contentStamp } from "../team/TeamWorkspaceCleanup.ts";
import { git, freezeCheckout, TeamGitError } from "../team/TeamGitSnapshot.ts";
import * as Arena from "./ArenaReducer.ts";
import * as Build from "./BuildReducer.ts";
import * as Store from "./WorkbenchStore.ts";
import { exceededDispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as Workers from "./WorkbenchWorkers.ts";

const isWorkbenchError = Schema.is(WorkbenchRpcError);
const isGitError = Schema.is(TeamGitError);

export function buildPacket(
  context: Store.WaveContext,
  attempt: Attempt,
  wave: Wave,
  diff?: string,
) {
  if (wave.arena)
    return {
      ...context,
      packet: JSON.stringify({
        request: context.packet,
        stage: attempt.stage,
        baseSha: attempt.baseSha,
      }),
    };
  const plan = context.build!;
  const slice = plan.slices.find((s) => s.id === attempt.slotId);
  return {
    ...context,
    skills: attempt.stage === "audit" ? [] : (slice?.skillRefs ?? context.skills),
    packet: JSON.stringify({
      request: context.packet,
      stage: attempt.stage,
      slice,
      baseSha: attempt.baseSha,
      ...(attempt.stage === "resolve" ? { conflicts: wave.build!.conflict?.files } : {}),
      ...(attempt.stage === "fix" ? { findings: plan.findings } : {}),
      diff,
    }),
  };
}

export function make(
  store: Store.WorkbenchStore["Service"],
  workers: Effect.Success<typeof Workers.make>,
  trees: Effect.Success<typeof Candidates.makeCandidates>,
  env: EnvironmentId,
  stop: (attempt: Attempt) => Effect.Effect<void>,
) {
  return Effect.fn("BuildRunner.run")(function* (job: Store.WorkbenchEffect) {
    const work = yield* store.work(job);
    if (!work) return;
    const { wave, attempt, context, projectId } = work;
    const { id, stage, worktreePath: cwd } = attempt;
    const plan = context.build!;
    const build = wave.build!;
    const shared = context.arena ?? plan;
    const { checkout } = shared;
    const selected = () =>
      wave.arena ? Arena.candidate(wave.arena, attempt.candidateId) : Build.finalCandidate(build);
    const resource = { threadId: job.threadId, waveId: wave.id, projectId };
    const finish = (result: Build.Finish) =>
      store.transact(resource, (state) =>
        wave.arena
          ? Arena.finish(env, state, id, result, trees.location)
          : Build.finish(env, state, id, result, trees.location),
      );
    if (stage === "gate" && attempt.status === "running") {
      yield* finish({
        kind: "unknown",
        error: "Gate interrupted. Its outcome is unknown. Approve a new run to retry.",
      });
      return;
    }
    const reconcile = () =>
      trees.publish(
        checkout,
        selected(),
        Effect.succeed(false),
        (status) => finish({ kind: "publish", status }),
        true,
      );
    if (stage === "publish" && shared.publishIntent) {
      yield* reconcile();
      return;
    }
    const perform = Effect.gen(function* () {
      const claimed = yield* store.transact(resource, (state) => {
        const current = state.attempts.find((a) => a.id === id);
        if (
          !current ||
          !["running", "queued"].includes(current.status) ||
          (state.wave?.status !== "running" && stage !== "dispose")
        )
          return null;
        const change =
          stage === "gate"
            ? wave.arena
              ? Arena.claim(env, state, current, trees.location)
              : Build.checkApproval(env, state, "execute_gate")
            : undefined;
        const next = change?.wave ?? {
          ...state.wave!,
          revision: state.wave!.revision + 1,
          updatedAt: state.at,
        };
        return {
          ...change,
          wave:
            stage === "gate" && !wave.arena
              ? { ...next, build: { ...build, gate: { ...build.gate, status: "running" } } }
              : next,
          attempts: [{ ...current, status: "running", startedAt: current.startedAt ?? state.at }],
        };
      });
      if (!claimed) return;
      if (stage === "dispose") {
        const attempts = yield* store.attemptsFor(wave.id);
        const paths = new Map<string, string | undefined>();
        for (const previous of attempts) {
          yield* stop(previous);
          if (previous.childThreadId) yield* workers.cleanup(wave, previous);
          if (previous.worktreePath && !paths.has(previous.worktreePath))
            paths.set(previous.worktreePath, previous.baseSha);
        }
        const retained: string[] = [];
        for (const [path, expectedHead] of paths) {
          const stamp = shared.stamps[path];
          if (!(yield* trees.dispose(checkout, wave.id, path, stamp, expectedHead)))
            retained.push(path);
        }
        if (
          !wave.arena &&
          !retained.length &&
          (wave.publishOutcome === "published" || wave.status === "cancelled")
        ) {
          for (const candidate of build.candidates) yield* trees.releaseRef(checkout, candidate);
        }
        if (wave.arena && context.arena?.retiring && !retained.length) {
          for (const item of wave.arena.candidates) yield* trees.releaseRef(checkout, item);
          if (wave.arena.frozenInputSha)
            yield* trees.releaseInput(checkout, wave.id, wave.arena.frozenInputSha);
        }
        yield* finish({ kind: "disposed", paths: retained });
        return;
      }
      const parent = yield* workers.parent(wave.parentThreadId);
      if (parent.projectId !== projectId || (yield* workers.workspace(parent)) !== context.cwd)
        return yield* Workers.refused("Build parent changed.");
      if (
        (stage === "gate" || stage === "publish") &&
        exceededDispatchModeLimit(yield* workers.dispatchLimit(parent), context.grant)
      ) {
        return yield* Workers.refused("Build permissions changed. Review the new request.");
      }
      if (stage === "freeze" && wave.arena?.frozenInputSha) {
        yield* trees.retainInput(checkout, wave.id, wave.arena.frozenInputSha);
        yield* store.transact(resource, (state) =>
          Arena.finish(env, state, id, { kind: "frozen" }, trees.location),
        );
        return;
      }
      if (stage === "publish") {
        if (wave.arena?.frozenInputSha && wave.arena.frozenInputSha !== checkout.baseHeadSha) {
          yield* finish({ kind: "publish", status: "patch_kept" });
          return;
        }
        const intent = store
          .transact(resource, (state) => {
            if (
              state.wave?.status !== "running" ||
              !state.attempts.some((a) => a.id === id && a.status === "running")
            )
              return null;
            return wave.arena
              ? Arena.claim(env, state, attempt, trees.location)
              : Build.checkApproval(env, state, "publish_checkout");
          })
          .pipe(Effect.map(Boolean));
        yield* trees.publish(
          checkout,
          selected(),
          intent,
          (status, current) =>
            finish({ kind: "publish", status, ...(current ? { checkout: current } : {}) }),
          false,
          wave.arena?.publishedId ? Arena.candidate(wave.arena, wave.arena.publishedId) : undefined,
        );
        return;
      }
      if (stage === "compose") {
        const composition = plan.composition!;
        const ordered = composition.ids.map((key) => build.candidates.find((c) => c.id === key)!);
        const result = yield* trees.compose(
          checkout,
          wave.id,
          composition.id,
          ordered,
          composition.integration
            ? { integration: composition.integration, index: composition.index }
            : undefined,
        );
        yield* finish(result);
        return;
      }
      if (!cwd) return yield* Workers.invalid("Missing worktree.");
      if (stage === "gate") {
        const gate = wave.arena
          ? wave.arena.participants.find((p) => p.candidateId === attempt.candidateId)!.gate
          : build.gate;
        const result = yield* trees.verify(
          checkout,
          selected(),
          id,
          gate.command,
          gate.digest!,
          wave.budget.timeoutMs,
          (artifactId, outputBytes) =>
            store.transact(resource, (state) => {
              if (
                state.wave?.status !== "running" ||
                !state.attempts.some((a) => a.id === id && a.status === "running")
              )
                throw Workers.refused("Gate cancelled.");
              if (state.wave.arena) return Arena.progress(state, id, artifactId, outputBytes);
              return {
                wave: {
                  ...state.wave,
                  revision: state.wave.revision + 1,
                  updatedAt: state.at,
                  build: {
                    ...state.wave.build!,
                    gate: { ...state.wave.build!.gate, artifactId, outputBytes },
                  },
                },
              };
            }),
        );
        yield* finish({ kind: "gate", ...result });
        return;
      }
      let diff: string | undefined;
      if (stage === "resolve") {
        const integration = plan.composition?.integration;
        if (
          !integration ||
          integration.worktreePath !== cwd ||
          cwd !== trees.location(wave.id, plan.composition!.id)
        )
          return yield* Workers.refused("Unexpected conflict tree.");
        yield* trees.prepareTree(
          checkout,
          wave.id,
          plan.composition!.id,
          checkout.baseHeadSha,
          true,
        );
      } else {
        if (!attempt.baseSha || cwd !== trees.location(wave.id, id))
          return yield* Workers.refused("Unexpected worker location.");
        if (stage === "audit" || stage === "fix") {
          const candidate = Build.finalCandidate(build);
          const repo = yield* trees.validate(checkout, candidate);
          if (repo.sealedSha !== attempt.baseSha)
            return yield* Workers.refused("Candidate changed.");
          const patch = yield* store.artifact(wave.parentThreadId, candidate.patchArtifactId!);
          if (
            !patch ||
            patch.kind !== "candidate_diff" ||
            new TextEncoder().encode(patch.body).length > 512 * 1024
          )
            return yield* Workers.invalid("A complete review requires a patch under 512 KiB.");
          diff = patch.body;
        }
        yield* trees.prepareTree(checkout, wave.id, id, attempt.baseSha, !!attempt.startedAt);
      }
      if (!(yield* store.work(job))) return;
      const packet = buildPacket(context, attempt, wave, diff);
      const runId = yield* workers.launch(wave, attempt, packet);
      const registered = yield* store.transact(resource, (state) => {
        if (
          state.wave?.status !== "running" ||
          !state.attempts.some((a) => a.id === id && a.status === "running")
        )
          return null;
        return {
          wave: { ...state.wave, revision: state.wave.revision + 1, updatedAt: state.at },
          attempts: [{ ...state.attempts.find((a) => a.id === id)!, runId }],
        };
      });
      if (!registered) {
        yield* workers.cleanup(wave, { ...attempt, runId });
        return;
      }
      const output = yield* workers.result(wave, { ...attempt, runId }, packet, projectId);
      if (!(yield* store.work(job))) return;
      if (output.kind === "audit") {
        const actual = yield* freezeCheckout(cwd);
        const stamp = yield* contentStamp(cwd);
        if (
          actual.baseHeadSha !== attempt.baseSha ||
          actual.canonicalRepoRoot !== checkout.canonicalRepoRoot ||
          stamp.tree !== stamp.index ||
          stamp.all !== stamp.tree ||
          stamp.tree !== (yield* git(cwd, ["rev-parse", "HEAD^{tree}"]))
        )
          return yield* Workers.refused("Audit checkout was modified.");
        yield* finish({ ...output, stamp });
        return;
      }
      if (stage === "resolve") {
        yield* finish({ kind: "resolved" });
        return;
      }
      const paths = context.arena
        ? context.arena.allowedPaths
        : stage === "slice"
          ? (plan.slices.find((s) => s.id === attempt.slotId)!.allowedPaths ?? [])
          : plan.slices.every((s) => s.allowedPaths?.length)
            ? plan.slices.flatMap((s) => s.allowedPaths ?? [])
            : [];
      const result = yield* trees.seal(
        checkout,
        wave.id,
        id,
        attempt.baseSha!,
        paths,
        stage === "fix" ? checkout.baseHeadSha : attempt.baseSha!,
      );
      yield* finish({
        kind: "sealed",
        ...result,
        ...("summary" in output && output.summary ? { summary: output.summary } : {}),
      });
    });
    const elapsed = attempt.startedAt
      ? (yield* Clock.currentTimeMillis) - Date.parse(attempt.startedAt)
      : 0;
    const remaining = wave.budget.timeoutMs - elapsed;
    const task =
      stage === "publish" || stage === "dispose" || stage === "gate"
        ? perform
        : remaining <= 0
          ? Effect.fail(Workers.invalid("Attempt expired during recovery."))
          : perform.pipe(Effect.timeout(remaining));
    yield* task.pipe(
      Effect.catch((cause) =>
        Effect.gen(function* () {
          // A failure after the durable intent (including a lost Git response)
          // must not leave an unresolvable approval or repeat the merge.
          if (stage === "publish") {
            const pending = (yield* store.work(job))?.context;
            if (pending?.build?.publishIntent || pending?.arena?.publishIntent)
              return yield* reconcile();
          }
          if (stage === "dispose") {
            const attempts = yield* store.attemptsFor(wave.id);
            return yield* finish({
              kind: "disposed",
              paths: [
                ...new Set(attempts.flatMap((a) => (a.worktreePath ? [a.worktreePath] : []))),
              ],
            });
          }
          return yield* finish({
            kind: "failed",
            error: isWorkbenchError(cause)
              ? cause.message
              : isGitError(cause)
                ? cause.operation === "allowedPaths"
                  ? "Changes outside allowed paths."
                  : cause.message
                : "Build step failed. Check the worktree and retry.",
          });
        }),
      ),
    );
  });
}
