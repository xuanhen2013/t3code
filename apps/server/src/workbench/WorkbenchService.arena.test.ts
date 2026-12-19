// oxlint-disable effecttsgo/node-builtin-import -- The scenarios exercise real Git checkouts.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

import { expect, it } from "@effect/vitest";
import {
  WorkbenchStartWaveInput,
  type BuildGate,
  type ModelSelection,
  type PendingAction,
  type WorkbenchGetResult,
} from "@t3tools/contracts";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import {
  challenge,
  execute,
  git,
  threadId,
  withFixture,
  type BuildFixture,
  type Launch,
} from "../../testkit/WorkbenchServiceFixture.ts";
import { gateDigest } from "../team/TeamGateRunner.ts";
import { verificationRequest } from "../team/TeamWorkspaces.ts";
import { withTurnStartReservation } from "../workspace/workspaceLease.ts";
import * as WorkbenchService from "./WorkbenchService.ts";

const third = { ...execute, model: "gpt-6-mini" };
const models = [execute, challenge, third];
const fixtureOptions = { extraCodexModels: [third.model] };
const simpleGate = { executable: process.execPath, args: ["-e", "console.log('gate passed')"] };
const decodeStart = Schema.decodeEffect(WorkbenchStartWaveInput);

const prependPath = (directory: string) => {
  const previousPath = process.env.PATH;
  process.env.PATH = `${directory}${NodePath.delimiter}${previousPath ?? ""}`;
  return () => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  };
};

const waveIn = (view: WorkbenchGetResult, waveId: string) => {
  const wave = view.waves.find((item) => item.id === waveId);
  if (!wave?.arena) throw new Error(`Missing arena ${waveId}`);
  return { ...wave, arena: wave.arena };
};

const waitFor = (
  service: WorkbenchService.WorkbenchService["Service"],
  predicate: (view: WorkbenchGetResult) => boolean,
) =>
  service.subscribe({ threadId }).pipe(
    Stream.mapEffect(() => service.get({ threadId })),
    Stream.tap((view) => {
      if (predicate(view)) return Effect.void;
      const terminal = view.waves.find(
        (wave) =>
          wave.kind === "arena" && (wave.status === "failed" || wave.status === "cancelled"),
      );
      return terminal
        ? Effect.die(
            new Error(`Arena ${terminal.status}: ${terminal.arena?.error ?? "unknown error"}`),
          )
        : Effect.void;
    }),
    Stream.filter(predicate),
    Stream.runHead,
    Effect.map(Option.getOrThrow),
  );

const checkoutFor = (worker: Launch) => {
  const strategy = worker.input.workspaceStrategy;
  if (strategy?.type !== "existing_worktree") throw new Error("Worker has no isolated checkout");
  return strategy.worktreePath;
};

const complete = (
  fixture: BuildFixture,
  worker: Launch,
  status: "completed" | "failed" = "completed",
) => {
  const result = fixture.pending.get(worker.threadId);
  if (!result) throw new Error("Missing worker result");
  return Deferred.succeed(result, {
    status,
    ...(status === "completed"
      ? { output: { value: { summary: `Result for ${worker.input.modelSelection?.model}` } } }
      : {}),
  });
};

const actionFor = (
  view: WorkbenchGetResult,
  waveId: string,
  kind: PendingAction["kind"],
  candidateId?: string,
) =>
  view.actions.find(
    (action) =>
      action.waveId === waveId && action.kind === kind && action.candidateId === candidateId,
  );

const participantFor = (view: WorkbenchGetResult, waveId: string, model: ModelSelection) => {
  const participant = waveIn(view, waveId).arena.participants.find(
    (item) => item.model.instanceId === model.instanceId && item.model.model === model.model,
  );
  if (!participant) throw new Error(`Missing participant ${model.model}`);
  return participant;
};

const candidateFor = (view: WorkbenchGetResult, waveId: string, model: ModelSelection) => {
  const id = participantFor(view, waveId, model).candidateId;
  const candidate = waveIn(view, waveId).arena.candidates.find((item) => item.id === id);
  if (!candidate) throw new Error(`Missing candidate for ${model.model}`);
  return candidate;
};

const startArena = (
  fixture: BuildFixture,
  name: string,
  selections: readonly ModelSelection[] = models.slice(0, 2),
  options: {
    gate?: BuildGate;
    includeDirty?: boolean;
    human?: boolean;
    defaultParticipants?: boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const overrides = {
      ...(options.defaultParticipants ? {} : { participants: selections }),
      gate: options.gate ?? simpleGate,
      ...(options.includeDirty === undefined ? {} : { includeDirty: options.includeDirty }),
    };
    const request = yield* decodeStart({
      threadId,
      requestId: `${name}-start`,
      kind: "arena",
      intent: "Implement the same change independently",
      overrides,
    });
    if (options.includeDirty !== undefined)
      expect(request.overrides?.includeDirty).toBe(options.includeDirty);
    if (options.defaultParticipants) expect(request.overrides?.participants).toBeUndefined();
    const started = yield* fixture.service.startWave(request, options.human ?? true);
    if (!started.wave) throw new Error("Arena did not return a wave");
    return started.wave.id;
  });

const takeWorker = (fixture: BuildFixture, waveId: string) =>
  Effect.raceFirst(
    Queue.take(fixture.launched),
    waitFor(fixture.service, (view) => {
      const wave = waveIn(view, waveId);
      return (
        wave.status === "failed" ||
        wave.status === "cancelled" ||
        (wave.status === "waiting" &&
          !view.attempts.some(
            (attempt) =>
              attempt.waveId === waveId &&
              ["queued", "running", "waiting"].includes(attempt.status),
          ))
      );
    }).pipe(
      Effect.flatMap((view) => {
        const wave = waveIn(view, waveId);
        const errors = view.attempts.flatMap((attempt) => (attempt.error ? [attempt.error] : []));
        return Effect.die(
          new Error(`Arena ${wave.status}: ${wave.arena.error ?? errors.join("; ")}`),
        );
      }),
    ),
  );

const collectWorkers = (fixture: BuildFixture, waveId: string, count: number) =>
  Effect.forEach(Array.from({ length: count }), () => takeWorker(fixture, waveId));

const workerFor = (workers: readonly Launch[], selection: ModelSelection) => {
  const worker = workers.find(
    ({ input }) =>
      input.modelSelection?.instanceId === selection.instanceId &&
      input.modelSelection.model === selection.model,
  );
  if (!worker) throw new Error(`No launch for ${selection.model}`);
  return worker;
};

const sealWorkers = (
  fixture: BuildFixture,
  waveId: string,
  workers: readonly Launch[],
  selections: readonly ModelSelection[],
) =>
  Effect.gen(function* () {
    for (const [index, selection] of selections.entries()) {
      const worker = workerFor(workers, selection);
      NodeFS.writeFileSync(NodePath.join(checkoutFor(worker), "choice.txt"), `${index + 1}\n`);
    }
    for (const worker of workers.toReversed()) yield* complete(fixture, worker);
    return yield* waitFor(fixture.service, (view) => {
      const arena = waveIn(view, waveId).arena;
      return selections.every((selection) => {
        const participant = arena.participants.find(
          (item) =>
            item.model.instanceId === selection.instanceId && item.model.model === selection.model,
        );
        return (
          !!participant?.candidateId &&
          !!actionFor(view, waveId, "execute_gate", participant.candidateId)
        );
      });
    });
  });

const approveGate = (
  fixture: BuildFixture,
  waveId: string,
  view: WorkbenchGetResult,
  selection: ModelSelection,
  name: string,
) =>
  Effect.gen(function* () {
    const candidate = candidateFor(view, waveId, selection);
    const action = actionFor(view, waveId, "execute_gate", candidate.id);
    if (!action) throw new Error(`Missing gate action for ${selection.model}`);
    yield* fixture.service.resolveAction({
      ...action,
      threadId,
      requestId: name,
      decision: "accept",
    });
    return yield* waitFor(fixture.service, (next) => {
      const status = participantFor(next, waveId, selection).gate.status;
      return status === "passed" || status === "failed";
    });
  });

const readyArena = (fixture: BuildFixture, name: string, selections = models.slice(0, 2)) =>
  Effect.gen(function* () {
    const waveId = yield* startArena(fixture, name, selections);
    const workers = yield* collectWorkers(fixture, waveId, selections.length);
    let view = yield* sealWorkers(fixture, waveId, workers, selections);
    for (const [index, selection] of selections.entries()) {
      view = yield* approveGate(fixture, waveId, view, selection, `${name}-gate-${index}`);
      expect(participantFor(view, waveId, selection).gate.status).toBe("passed");
    }
    view = yield* waitFor(fixture.service, (next) =>
      selections.every(
        (selection) =>
          !!actionFor(next, waveId, "choose_candidate", candidateFor(next, waveId, selection).id),
      ),
    );
    return { waveId, workers, view };
  });

const choose = (
  fixture: BuildFixture,
  waveId: string,
  view: WorkbenchGetResult,
  selection: ModelSelection,
  requestId: string,
) => {
  const candidate = candidateFor(view, waveId, selection);
  const action = actionFor(view, waveId, "choose_candidate", candidate.id);
  if (!action) throw new Error(`Missing choice action for ${selection.model}`);
  return fixture.service.resolveAction({ ...action, threadId, requestId, decision: "accept" });
};

const reserveParent = (repo: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const holding = yield* Deferred.make<void>();
    const release = yield* Deferred.make<void>();
    const blocked = yield* Deferred.make<void>();
    const holder = yield* withTurnStartReservation(
      fs,
      path,
      repo,
      Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
    ).pipe(Effect.forkChild({ startImmediately: true }));
    yield* Deferred.await(holding);
    const tracker: Quiescence.QuiescenceTracker = {
      busy: (effect) => effect,
      waiting: (effect) => Deferred.succeed(blocked, undefined).pipe(Effect.andThen(effect)),
      enqueue: () => () => {},
    };
    return {
      tracker,
      blocked: Deferred.await(blocked),
      release: Deferred.succeed(release, undefined).pipe(Effect.andThen(Fiber.join(holder))),
    };
  });

it.live(
  "isolates three out-of-order candidates, gates each exact commit, and preserves refs and unknown files",
  () =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, baseDir, baseSha, service } = fixture;
          const marker = NodePath.join(baseDir, "arena-gates.jsonl");
          const gate = {
            executable: process.execPath,
            args: [
              "-e",
              `const fs = require('node:fs'); const cp = require('node:child_process'); const choice = fs.readFileSync('choice.txt', 'utf8').trim(); const sha = cp.execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(); fs.appendFileSync(${JSON.stringify(marker)}, JSON.stringify({ choice, sha }) + '\\n'); console.log('gate for ' + choice); if (choice === '2') process.exit(1);`,
            ],
          };
          const waveId = yield* startArena(fixture, "isolation", models, { gate });
          const workers = yield* collectWorkers(fixture, waveId, 3);
          const firstView = yield* service.get({ threadId });
          const arena = waveIn(firstView, waveId).arena;
          expect(arena.baseSha).toBe(baseSha);
          expect(arena.participants.map((item) => item.slotId)).toEqual([
            "slot-1",
            "slot-2",
            "slot-3",
          ]);
          const paths = workers.map(checkoutFor);
          expect(new Set(paths).size).toBe(3);
          for (const [index, selection] of models.entries()) {
            const worker = workerFor(workers, selection);
            const cwd = checkoutFor(worker);
            expect(cwd).not.toBe(repo);
            expect(git(cwd, "rev-parse", "HEAD")).toBe(baseSha);
            expect(
              firstView.attempts.find((attempt) => attempt.childThreadId === worker.threadId),
            ).toMatchObject({
              stage: "slice",
              slotId: `slot-${index + 1}`,
              baseSha,
              readOnly: "isolated",
            });
          }
          let view = yield* sealWorkers(fixture, waveId, workers, models);
          expect(NodeFS.existsSync(marker)).toBe(false);
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          const candidates = models.map((selection) => candidateFor(view, waveId, selection));
          expect(new Set(candidates.map((candidate) => candidate.id)).size).toBe(3);
          for (const selection of models)
            expect(participantFor(view, waveId, selection).summary).toBe(
              `Result for ${selection.model}`,
            );
          for (const [index, candidate] of candidates.entries()) {
            const record = candidate.repositories[0]!;
            const gateState = participantFor(view, waveId, models[index]!).gate;
            expect(record.baseSha).toBe(baseSha);
            expect(git(repo, "rev-parse", record.ref)).toBe(record.sealedSha);
            expect(git(repo, "show", `${record.sealedSha}:choice.txt`)).toBe(String(index + 1));
            expect(git(repo, "merge-base", "--is-ancestor", baseSha, record.sealedSha)).toBe("");
            expect(gateState).toMatchObject({
              status: "approval",
              sha: record.sealedSha,
              command: gate,
            });
            expect(gateState.digest).toBe(
              gateDigest(verificationRequest(candidate, gateState.cwd!, gate)),
            );
          }
          expect(
            new Set(
              candidates.map(
                (candidate) => actionFor(view, waveId, "execute_gate", candidate.id)!.digest,
              ),
            ).size,
          ).toBe(3);
          const gate0 = actionFor(view, waveId, "execute_gate", candidates[0]!.id)!;
          const forged = yield* service
            .resolveAction({
              ...gate0,
              candidateId: candidates[1]!.id,
              threadId,
              requestId: "forged-gate",
              decision: "accept",
            })
            .pipe(Effect.result);
          expect(Result.isFailure(forged)).toBe(true);
          expect(NodeFS.existsSync(marker)).toBe(false);
          yield* Effect.forEach(
            [2, 0, 1],
            (index) =>
              service.resolveAction({
                ...actionFor(view, waveId, "execute_gate", candidates[index]!.id)!,
                threadId,
                requestId: `isolation-gate-${index}`,
                decision: "accept",
              }),
            { concurrency: "unbounded" },
          );
          view = yield* waitFor(service, (next) =>
            models.every((selection) =>
              ["passed", "failed"].includes(participantFor(next, waveId, selection).gate.status),
            ),
          );
          for (const [index, selection] of models.entries()) {
            const gateState = participantFor(view, waveId, selection).gate;
            expect(gateState.status).toBe(index === 1 ? "failed" : "passed");
            expect(gateState.sha).toBe(candidates[index]!.repositories[0]!.sealedSha);
            expect(gateState.exitCode).toBe(index === 1 ? 1 : 0);
            expect(gateState.artifactId).toBeDefined();
            const log = yield* service.readArtifact({
              threadId,
              artifactId: gateState.artifactId!,
              kind: "gate_log",
            });
            expect(log.text).toContain(`gate for ${index + 1}`);
          }
          const invocations = NodeFS.readFileSync(marker, "utf8")
            .trim()
            .split("\n")
            .map((line) => JSON.parse(line) as { choice: string; sha: string })
            .sort((a, b) => a.choice.localeCompare(b.choice));
          expect(invocations).toEqual(
            candidates.map((candidate, index) => ({
              choice: String(index + 1),
              sha: candidate.repositories[0]!.sealedSha,
            })),
          );
          view = yield* waitFor(
            service,
            (next) =>
              !!actionFor(next, waveId, "choose_candidate", candidates[0]!.id) &&
              !!actionFor(next, waveId, "choose_candidate", candidates[2]!.id),
          );
          const forgedChoice = yield* service
            .resolveAction({
              ...actionFor(view, waveId, "choose_candidate", candidates[0]!.id)!,
              candidateId: candidates[2]!.id,
              threadId,
              requestId: "forged-choice",
              decision: "accept",
            })
            .pipe(Effect.result);
          expect(Result.isFailure(forgedChoice)).toBe(true);
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          const unknown = NodePath.join(checkoutFor(workerFor(workers, models[1]!)), "unknown.txt");
          NodeFS.writeFileSync(unknown, "preserve after sealing\n");
          yield* choose(fixture, waveId, view, models[0]!, "choose-first");
          view = yield* waitFor(
            service,
            (next) =>
              waveIn(next, waveId).publishOutcome === "published" &&
              waveIn(next, waveId).arena.cleanupPending !== undefined,
          );
          const published = waveIn(view, waveId);
          expect(published.arena.winnerId).toBe(candidates[0]!.id);
          expect(published.arena.publishedId).toBe(candidates[0]!.id);
          expect(published.waitReasons).toContain("cleanup_pending");
          expect(published.arena.cleanupPending).toContain(NodePath.dirname(unknown));
          expect(NodeFS.readFileSync(unknown, "utf8")).toBe("preserve after sealing\n");
          expect(git(repo, "rev-parse", "HEAD")).toBe(candidates[0]!.repositories[0]!.sealedSha);
          expect(NodeFS.readFileSync(NodePath.join(repo, "choice.txt"), "utf8")).toBe("1\n");
          for (const candidate of candidates)
            expect(git(repo, "rev-parse", candidate.repositories[0]!.ref)).toBe(
              candidate.repositories[0]!.sealedSha,
            );
        }),
      fixtureOptions,
    ),
);

it.live(
  "freezes an explicitly included dirty checkout without including parent edits in candidate diffs or overwriting them",
  () =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, baseSha, service } = fixture;
          NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "staged parent\n");
          git(repo, "add", "shared.txt");
          NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "dirty parent\n");
          NodeFS.writeFileSync(NodePath.join(repo, "parent-input.txt"), "untracked parent\n");
          const beforeIndex = git(repo, "write-tree");
          const beforeStatus = git(repo, "status", "--porcelain=v1", "--untracked-files=all");
          const waveId = yield* startArena(fixture, "dirty-input", models.slice(0, 2), {
            includeDirty: true,
          });
          const workers = yield* collectWorkers(fixture, waveId, 2);
          let view = yield* service.get({ threadId });
          const arena = waveIn(view, waveId).arena;
          const frozen = arena.frozenInputSha;
          expect(arena.baseSha).toBe(baseSha);
          expect(frozen).toBeDefined();
          expect(frozen).not.toBe(baseSha);
          expect(git(repo, "merge-base", "--is-ancestor", baseSha, frozen!)).toBe("");
          for (const worker of workers) {
            const cwd = checkoutFor(worker);
            expect(git(cwd, "rev-parse", "HEAD")).toBe(frozen);
            expect(NodeFS.readFileSync(NodePath.join(cwd, "shared.txt"), "utf8")).toBe(
              "dirty parent\n",
            );
            expect(NodeFS.readFileSync(NodePath.join(cwd, "parent-input.txt"), "utf8")).toBe(
              "untracked parent\n",
            );
          }
          expect(git(repo, "write-tree")).toBe(beforeIndex);
          expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(beforeStatus);
          view = yield* sealWorkers(fixture, waveId, workers, models.slice(0, 2));
          for (const selection of models.slice(0, 2)) {
            const candidate = candidateFor(view, waveId, selection);
            expect(candidate.patchArtifactId).toBeDefined();
            const diff = yield* service.readArtifact({
              threadId,
              artifactId: candidate.patchArtifactId!,
              kind: "candidate_diff",
            });
            const candidateDiff = yield* service.readArtifact({
              threadId,
              artifactId: candidate.id,
              kind: "candidate_diff",
            });
            expect(candidateDiff).toEqual({ ...diff, artifactId: candidate.id });
            expect(diff.text).toContain("choice.txt");
            expect(diff.text).not.toContain("parent-input.txt");
            expect(diff.text).not.toContain("shared.txt");
            expect(
              git(repo, "diff", "--name-only", frozen!, candidate.repositories[0]!.sealedSha),
            ).toBe("choice.txt");
          }
          for (const [index, selection] of models.slice(0, 2).entries())
            view = yield* approveGate(fixture, waveId, view, selection, `dirty-gate-${index}`);
          view = yield* waitFor(
            service,
            (next) =>
              !!actionFor(next, waveId, "choose_candidate", candidateFor(next, waveId, execute).id),
          );
          const winner = candidateFor(view, waveId, execute);
          yield* choose(fixture, waveId, view, execute, "dirty-choose");
          view = yield* waitFor(
            service,
            (next) => waveIn(next, waveId).publishOutcome === "patch_kept",
          );
          expect(waveIn(view, waveId).status).toBe("succeeded");
          expect(waveIn(view, waveId).waitReasons).toEqual([]);
          expect(waveIn(view, waveId).completedAt).toBeDefined();
          expect(waveIn(view, waveId).arena.winnerId).toBe(winner.id);
          // Subsequent Spec edits must not retroactively invalidate a settled dirty-input Arena.
          yield* service.patchSpec({
            threadId,
            requestId: "dirty-after-spec-edit",
            patch: {
              blockId: "goal-after-dirty",
              expectedBlockVersion: 0,
              value: { kind: "goal", content: "Later goal after dirty Arena settled" },
            },
          });
          const afterEdit = yield* service.get({ threadId });
          expect(waveIn(afterEdit, waveId).status).toBe("succeeded");
          expect(waveIn(afterEdit, waveId).waitReasons).toEqual([]);
          // User can still switch to the other passing candidate from a settled dirty-input Arena.
          yield* service.control(
            {
              threadId,
              waveId,
              requestId: "dirty-rechoose",
              expectedRevision: waveIn(afterEdit, waveId).revision,
              command: "rechoose",
            },
            true,
          );
          const rechoosing = yield* service.get({ threadId });
          expect(waveIn(rechoosing, waveId).waitReasons).toContain("user_decision");
          expect(waveIn(rechoosing, waveId).arena.winnerId).toBeUndefined();
          expect(git(repo, "rev-parse", winner.repositories[0]!.ref)).toBe(
            winner.repositories[0]!.sealedSha,
          );
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          expect(git(repo, "write-tree")).toBe(beforeIndex);
          expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(beforeStatus);
          expect(NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")).toBe(
            "dirty parent\n",
          );
          expect(NodeFS.readFileSync(NodePath.join(repo, "parent-input.txt"), "utf8")).toBe(
            "untracked parent\n",
          );
          expect(NodeFS.existsSync(NodePath.join(repo, "choice.txt"))).toBe(false);
        }),
      fixtureOptions,
    ),
);

it.live.each(["live", "recovery"] as const)(
  "releases retained arena refs after thread deletion through %s",
  (mode) =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, baseSha } = fixture;
          if (mode === "live") yield* fixture.service.recover;
          NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "parent edit\n");
          const beforeIndex = git(repo, "write-tree");
          const beforeStatus = git(repo, "status", "--porcelain=v1", "--untracked-files=all");
          const waveId = yield* startArena(fixture, `retire-${mode}`, models.slice(0, 2), {
            includeDirty: true,
          });
          const workers = yield* collectWorkers(fixture, waveId, 2);
          const view = yield* sealWorkers(fixture, waveId, workers, models.slice(0, 2));
          const arena = waveIn(view, waveId).arena;
          const inputRef = `refs/t3/team/${waveId}/input`;
          expect(arena.frozenInputSha).toBeDefined();
          expect(git(repo, "rev-parse", inputRef)).toBe(arena.frozenInputSha);
          for (const candidate of arena.candidates)
            expect(git(repo, "rev-parse", candidate.repositories[0]!.ref)).toBe(
              candidate.repositories[0]!.sealedSha,
            );
          expect(arena.candidates).toHaveLength(2);
          const unknown = NodePath.join(checkoutFor(workers[0]!), "unknown.txt");
          NodeFS.writeFileSync(unknown, "preserve worker edit\n");

          yield* fixture.markDeleted(mode === "live");
          if (mode === "recovery") yield* fixture.restart;
          const service = fixture.service;
          const retired = yield* service.subscribe({ threadId }).pipe(
            Stream.mapEffect(() => service.get({ threadId })),
            Stream.filter((next) => {
              const wave = waveIn(next, waveId);
              return wave.status === "cancelled" && wave.arena.cleanupPending !== undefined;
            }),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect(waveIn(retired, waveId).arena.cleanupPending).toContain(checkoutFor(workers[0]!));
          expect(NodeFS.readFileSync(unknown, "utf8")).toBe("preserve worker edit\n");
          expect(git(repo, "rev-parse", inputRef)).toBe(arena.frozenInputSha);
          for (const candidate of arena.candidates)
            expect(git(repo, "rev-parse", candidate.repositories[0]!.ref)).toBe(
              candidate.repositories[0]!.sealedSha,
            );

          NodeFS.unlinkSync(unknown);
          yield* fixture.restart;
          const reopened = fixture.service;
          yield* reopened.subscribe({ threadId }).pipe(
            Stream.mapEffect(() => reopened.get({ threadId })),
            Stream.filter((next) => {
              const wave = waveIn(next, waveId);
              return wave.status === "cancelled" && wave.arena.cleanupPending?.length === 0;
            }),
            Stream.runHead,
            Effect.map(Option.getOrThrow),
          );
          expect(git(repo, "for-each-ref", "--format=%(refname)", `refs/t3/team/${waveId}/`)).toBe(
            "",
          );
          for (const worker of workers) expect(NodeFS.existsSync(checkoutFor(worker))).toBe(false);
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          expect(git(repo, "write-tree")).toBe(beforeIndex);
          expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(beforeStatus);
          expect(NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")).toBe(
            "parent edit\n",
          );

          yield* fixture.restart;
          expect(git(repo, "for-each-ref", "--format=%(refname)", `refs/t3/team/${waveId}/`)).toBe(
            "",
          );
        }),
      { ...fixtureOptions, deletionEvents: true },
    ),
);

it.live(
  "retries one failed participant and cancels another without disturbing an already sealed candidate",
  () =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { service, launched } = fixture;
          const waveId = yield* startArena(fixture, "partial", models);
          const workers = yield* collectWorkers(fixture, waveId, 3);
          const first = workerFor(workers, models[0]!);
          const failed = workerFor(workers, models[1]!);
          const cancelled = workerFor(workers, models[2]!);
          NodeFS.writeFileSync(NodePath.join(checkoutFor(first), "choice.txt"), "first\n");
          yield* complete(fixture, first);
          yield* complete(fixture, failed, "failed");
          let view = yield* waitFor(service, (next) => {
            const a = next.attempts.find((attempt) => attempt.childThreadId === first.threadId);
            const b = next.attempts.find((attempt) => attempt.childThreadId === failed.threadId);
            return a?.status === "succeeded" && !!a.candidateId && b?.status === "failed";
          });
          const firstCandidate = candidateFor(view, waveId, models[0]!);
          const failedSlot = participantFor(view, waveId, models[1]!).slotId;
          const cancelledSlot = participantFor(view, waveId, models[2]!).slotId;
          yield* service.control({
            threadId,
            requestId: "retry-one",
            waveId,
            expectedRevision: waveIn(view, waveId).revision,
            command: "retry",
            slotId: failedSlot,
          });
          const retried = yield* takeWorker(fixture, waveId);
          expect(retried.input.modelSelection).toMatchObject(models[1]!);
          view = yield* waitFor(service, (next) =>
            next.attempts.some(
              (attempt) => attempt.childThreadId === retried.threadId && !!attempt.runId,
            ),
          );
          const retryAttempt = view.attempts.find(
            (attempt) => attempt.childThreadId === retried.threadId,
          )!;
          expect(retryAttempt).toMatchObject({ slotId: failedSlot, generation: 2, stage: "slice" });
          yield* service.control({
            threadId,
            requestId: "cancel-one",
            waveId,
            expectedRevision: waveIn(view, waveId).revision,
            command: "cancel",
            slotId: cancelledSlot,
          });
          yield* complete(fixture, cancelled);
          NodeFS.writeFileSync(NodePath.join(checkoutFor(retried), "choice.txt"), "retried\n");
          yield* complete(fixture, retried);
          view = yield* waitFor(
            service,
            (next) =>
              next.attempts.some(
                (attempt) =>
                  attempt.childThreadId === retried.threadId && attempt.status === "succeeded",
              ) &&
              next.attempts.some(
                (attempt) =>
                  attempt.childThreadId === cancelled.threadId && attempt.status === "cancelled",
              ),
          );
          expect(candidateFor(view, waveId, models[0]!).id).toBe(firstCandidate.id);
          expect(candidateFor(view, waveId, models[1]!).id).not.toBe(firstCandidate.id);
          expect(participantFor(view, waveId, models[2]!).candidateId).toBeUndefined();
          expect(yield* Queue.size(launched)).toBe(0);
          expect(git(fixture.repo, "rev-parse", "HEAD")).toBe(fixture.baseSha);
        }),
      fixtureOptions,
    ),
);

it.live(
  "waits for an overlapping parent turn reservation before publishing the chosen candidate",
  () =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, baseSha, service } = fixture;
          const ready = yield* readyArena(fixture, "reservation");
          const chosen = candidateFor(ready.view, ready.waveId, execute);
          const reservation = yield* reserveParent(repo);
          yield* choose(fixture, ready.waveId, ready.view, execute, "reserved-choose").pipe(
            Effect.provideService(Quiescence.Quiescence, reservation.tracker),
          );
          const observed = yield* Effect.raceFirst(
            reservation.blocked.pipe(Effect.as("blocked" as const)),
            waitFor(
              service,
              (view) => waveIn(view, ready.waveId).publishOutcome === "published",
            ).pipe(Effect.as("published" as const)),
          );
          expect(observed).toBe("blocked");
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          expect(NodeFS.existsSync(NodePath.join(repo, "choice.txt"))).toBe(false);
          yield* reservation.release;
          const done = yield* waitFor(
            service,
            (view) => waveIn(view, ready.waveId).publishOutcome === "published",
          );
          expect(waveIn(done, ready.waveId).arena.publishedId).toBe(chosen.id);
          expect(git(repo, "rev-parse", "HEAD")).toBe(chosen.repositories[0]!.sealedSha);
        }),
      fixtureOptions,
    ),
);

it.live("requires explicit capability approval for an agent-proposed Arena", () =>
  withFixture(
    (fixture) =>
      Effect.gen(function* () {
        const { service, launched, pending } = fixture;
        const waveId = yield* startArena(fixture, "agent", models.slice(0, 2), {
          human: false,
          defaultParticipants: true,
        });
        const view = yield* service.get({ threadId });
        expect(
          waveIn(view, waveId).arena.participants.map((participant) => participant.model),
        ).toEqual([expect.objectContaining(execute), expect.objectContaining(challenge)]);
        const action = actionFor(view, waveId, "request_capability");
        if (!action) throw new Error("Missing capability approval");
        expect(pending.size).toBe(0);
        expect(yield* Queue.size(launched)).toBe(0);
        const forged = yield* service
          .resolveAction({
            ...action,
            digest: "0".repeat(64),
            threadId,
            requestId: "agent-forged",
            decision: "accept",
          })
          .pipe(Effect.result);
        expect(Result.isFailure(forged)).toBe(true);
        expect(pending.size).toBe(0);
        yield* service.resolveAction({
          ...action,
          threadId,
          requestId: "agent-approve",
          decision: "accept",
        });
        const workers = yield* collectWorkers(fixture, waveId, 2);
        expect(workers.map((worker) => worker.input.modelSelection)).toEqual(
          expect.arrayContaining([
            expect.objectContaining(execute),
            expect.objectContaining(challenge),
          ]),
        );
        expect(workers.map(checkoutFor).every((cwd) => cwd !== fixture.repo)).toBe(true);
      }),
    fixtureOptions,
  ),
);

it.live.each([
  { name: "one", selections: [execute] },
  { name: "duplicate", selections: [execute, execute] },
  { name: "four", selections: [...models, { ...execute, model: "gpt-6-extra" }] },
])("rejects $name participants before launching a worker", ({ name, selections }) =>
  withFixture(
    (fixture) =>
      Effect.gen(function* () {
        const error = yield* fixture.service
          .startWave({
            threadId,
            requestId: `invalid-${name}`,
            kind: "arena",
            intent: "Compare implementations",
            overrides: { participants: selections, gate: simpleGate },
          })
          .pipe(Effect.flip);
        expect(error.code).toBe("invalid_request");
        expect(fixture.pending.size).toBe(0);
        expect((yield* fixture.service.get({ threadId })).waves).toEqual([]);
        expect(git(fixture.repo, "rev-parse", "HEAD")).toBe(fixture.baseSha);
      }),
    fixtureOptions,
  ),
);

it.live(
  "retains the chosen patch after a dirty-parent failure and retries its publication after approval",
  () =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, baseSha, service } = fixture;
          const ready = yield* readyArena(fixture, "publish-retry");
          const winner = candidateFor(ready.view, ready.waveId, execute);
          NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "parent edit\n");
          yield* choose(fixture, ready.waveId, ready.view, execute, "publish-retry-choose");
          let view = yield* waitFor(
            service,
            (next) => waveIn(next, ready.waveId).publishOutcome === "patch_kept",
          );
          expect(waveIn(view, ready.waveId).arena.winnerId).toBe(winner.id);
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          expect(git(repo, "rev-parse", winner.repositories[0]!.ref)).toBe(
            winner.repositories[0]!.sealedSha,
          );
          expect(NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")).toBe(
            "parent edit\n",
          );
          NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "base\n");
          yield* service.control({
            threadId,
            requestId: "publish-retry-control",
            waveId: ready.waveId,
            expectedRevision: waveIn(view, ready.waveId).revision,
            command: "retry",
          });
          view = yield* waitFor(service, (next) =>
            next.actions.some(
              (action) => action.waveId === ready.waveId && action.kind === "publish_checkout",
            ),
          );
          const action = view.actions.find(
            (item) => item.waveId === ready.waveId && item.kind === "publish_checkout",
          )!;
          expect(git(repo, "rev-parse", "HEAD")).toBe(baseSha);
          yield* service.resolveAction({
            ...action,
            threadId,
            requestId: "publish-retry-approve",
            decision: "accept",
          });
          view = yield* waitFor(
            service,
            (next) => waveIn(next, ready.waveId).publishOutcome === "published",
          );
          expect(waveIn(view, ready.waveId).arena.publishedId).toBe(winner.id);
          expect(git(repo, "rev-parse", "HEAD")).toBe(winner.repositories[0]!.sealedSha);
          expect(NodeFS.readFileSync(NodePath.join(repo, "choice.txt"), "utf8")).toBe("1\n");
        }),
      fixtureOptions,
    ),
);

it.live(
  "reselects a sibling candidate from its common base and retains the original winner ref",
  () =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, service } = fixture;
          const ready = yield* readyArena(fixture, "reselect");
          const first = candidateFor(ready.view, ready.waveId, execute);
          const second = candidateFor(ready.view, ready.waveId, challenge);
          const firstRecord = first.repositories[0]!;
          const secondRecord = second.repositories[0]!;
          expect(firstRecord.ref).toMatch(/^refs\/(?!heads\/|tags\/|remotes\/)/);
          expect(firstRecord.baseSha).toBe(fixture.baseSha);
          expect(secondRecord.baseSha).toBe(fixture.baseSha);
          expect(git(repo, "merge-base", firstRecord.sealedSha, secondRecord.sealedSha)).toBe(
            fixture.baseSha,
          );
          yield* choose(fixture, ready.waveId, ready.view, execute, "reselect-first");
          let view = yield* waitFor(
            service,
            (next) => waveIn(next, ready.waveId).arena.publishedId === first.id,
          );
          const firstHead = git(repo, "rev-parse", "HEAD");
          expect(firstHead).toBe(first.repositories[0]!.sealedSha);
          yield* service.control({
            threadId,
            requestId: "reselect-control",
            waveId: ready.waveId,
            expectedRevision: waveIn(view, ready.waveId).revision,
            command: "rechoose",
          });
          view = yield* waitFor(
            service,
            (next) => !!actionFor(next, ready.waveId, "choose_candidate", second.id),
          );
          yield* choose(fixture, ready.waveId, view, challenge, "reselect-second");
          view = yield* waitFor(
            service,
            (next) => waveIn(next, ready.waveId).arena.publishedId === second.id,
          );
          expect(waveIn(view, ready.waveId).arena.winnerId).toBe(second.id);
          expect(NodeFS.readFileSync(NodePath.join(repo, "choice.txt"), "utf8")).toBe("2\n");
          expect(git(repo, "rev-parse", "HEAD")).toBe(secondRecord.sealedSha);
          expect(git(repo, "write-tree")).toBe(
            git(repo, "rev-parse", `${secondRecord.sealedSha}^{tree}`),
          );
          expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe("");
          for (const candidate of [first, second])
            expect(git(repo, "rev-parse", candidate.repositories[0]!.ref)).toBe(
              candidate.repositories[0]!.sealedSha,
            );
        }),
      fixtureOptions,
    ),
);

it.live("preserves the index and worktree when a competing commit wins the reselect CAS", () =>
  withFixture(
    (fixture) =>
      Effect.gen(function* () {
        const { repo, baseDir, service } = fixture;
        const ready = yield* readyArena(fixture, "reselect-cas");
        const first = candidateFor(ready.view, ready.waveId, execute);
        const second = candidateFor(ready.view, ready.waveId, challenge);
        const firstSha = first.repositories[0]!.sealedSha;
        yield* choose(fixture, ready.waveId, ready.view, execute, "reselect-cas-first");
        let view = yield* waitFor(
          service,
          (next) => waveIn(next, ready.waveId).arena.publishedId === first.id,
        );
        yield* service.control({
          threadId,
          requestId: "reselect-cas-control",
          waveId: ready.waveId,
          expectedRevision: waveIn(view, ready.waveId).revision,
          command: "rechoose",
        });
        view = yield* waitFor(
          service,
          (next) => !!actionFor(next, ready.waveId, "choose_candidate", second.id),
        );
        const competingSha = git(
          repo,
          "commit-tree",
          `${firstSha}^{tree}`,
          "-p",
          firstSha,
          "-m",
          "external commit",
        );
        const beforeIndex = git(repo, "write-tree");
        const beforeStatus = git(repo, "status", "--porcelain=v1", "--untracked-files=all");
        const beforeBranch = git(repo, "symbolic-ref", "HEAD");
        const realGit = NodeChildProcess.execFileSync("which", ["git"], {
          encoding: "utf8",
        }).trim();
        const bin = NodePath.join(baseDir, "cas-bin");
        const marker = NodePath.join(baseDir, "cas-race");
        NodeFS.mkdirSync(bin);
        NodeFS.writeFileSync(
          NodePath.join(bin, "git"),
          [
            `#!${process.execPath}`,
            `const cp = require("node:child_process");`,
            `const fs = require("node:fs");`,
            `const args = process.argv.slice(2);`,
            `if (args.includes("update-ref") && args.includes("Arena: change candidate")) {`,
            `  const race = cp.spawnSync(${JSON.stringify(realGit)}, ["update-ref", args.at(-3), ${JSON.stringify(competingSha)}, args.at(-1)], { stdio: "inherit" });`,
            `  if (race.status !== 0) process.exit(90);`,
            `  fs.writeFileSync(${JSON.stringify(marker)}, "won");`,
            `}`,
            `const result = cp.spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" });`,
            `process.exit(result.status ?? 1);`,
          ].join("\n"),
          { mode: 0o755 },
        );
        const restorePath = yield* Effect.sync(() => prependPath(bin));
        yield* Effect.addFinalizer(() => Effect.sync(restorePath));
        yield* choose(fixture, ready.waveId, view, challenge, "reselect-cas-second");
        view = yield* waitFor(service, (next) => {
          const wave = waveIn(next, ready.waveId);
          return wave.arena.publishedId === second.id || wave.publishOutcome === "patch_kept";
        });
        expect(NodeFS.readFileSync(marker, "utf8")).toBe("won");
        expect(waveIn(view, ready.waveId).arena.publishedId).toBe(first.id);
        expect(waveIn(view, ready.waveId).publishOutcome).toBe("patch_kept");
        expect(git(repo, "symbolic-ref", "HEAD")).toBe(beforeBranch);
        expect(git(repo, "rev-parse", "HEAD")).toBe(competingSha);
        expect(git(repo, "write-tree")).toBe(beforeIndex);
        expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(beforeStatus);
        expect(NodeFS.readFileSync(NodePath.join(repo, "choice.txt"), "utf8")).toBe("1\n");
        for (const candidate of [first, second])
          expect(git(repo, "rev-parse", candidate.repositories[0]!.ref)).toBe(
            candidate.repositories[0]!.sealedSha,
          );
      }),
    fixtureOptions,
  ),
);

it.live.each(["dirty", "staged", "untracked", "advanced", "rewound", "merge"] as const)(
  "rechecks the published checkout under reservation when it becomes %s",
  (change) =>
    withFixture(
      (fixture) =>
        Effect.gen(function* () {
          const { repo, service } = fixture;
          const ready = yield* readyArena(fixture, `reselect-${change}`);
          const first = candidateFor(ready.view, ready.waveId, execute);
          const second = candidateFor(ready.view, ready.waveId, challenge);
          yield* choose(fixture, ready.waveId, ready.view, execute, `reselect-${change}-first`);
          let view = yield* waitFor(
            service,
            (next) => waveIn(next, ready.waveId).arena.publishedId === first.id,
          );
          yield* service.control({
            threadId,
            requestId: `reselect-${change}-control`,
            waveId: ready.waveId,
            expectedRevision: waveIn(view, ready.waveId).revision,
            command: "rechoose",
          });
          view = yield* waitFor(
            service,
            (next) => !!actionFor(next, ready.waveId, "choose_candidate", second.id),
          );
          const reservation = yield* reserveParent(repo);
          yield* choose(fixture, ready.waveId, view, challenge, `reselect-${change}-second`).pipe(
            Effect.provideService(Quiescence.Quiescence, reservation.tracker),
          );
          const observed = yield* Effect.raceFirst(
            reservation.blocked.pipe(Effect.as("blocked" as const)),
            waitFor(service, (next) => {
              const wave = waveIn(next, ready.waveId);
              return wave.arena.publishedId === second.id || wave.publishOutcome === "patch_kept";
            }).pipe(Effect.as("finished" as const)),
          );
          expect(observed).toBe("blocked");
          expect(git(repo, "rev-parse", "HEAD")).toBe(first.repositories[0]!.sealedSha);
          const expectedBranch = git(repo, "symbolic-ref", "HEAD");
          if (change === "dirty" || change === "staged") {
            NodeFS.writeFileSync(NodePath.join(repo, "shared.txt"), "preserve edit\n");
            if (change === "staged") git(repo, "add", "shared.txt");
          } else if (change === "untracked") {
            NodeFS.writeFileSync(NodePath.join(repo, "untracked.txt"), "preserve untracked\n");
          } else if (change === "advanced") {
            NodeFS.writeFileSync(NodePath.join(repo, "external.txt"), "external commit\n");
            git(repo, "add", "external.txt");
            git(repo, "commit", "-qm", "advance published checkout");
          } else if (change === "merge") {
            NodeFS.writeFileSync(
              NodePath.resolve(repo, git(repo, "rev-parse", "--git-path", "MERGE_HEAD")),
              `${second.repositories[0]!.sealedSha}\n`,
            );
          } else git(repo, "reset", "--hard", fixture.baseSha);
          const expectedHead = git(repo, "rev-parse", "HEAD");
          const expectedIndex = git(repo, "write-tree");
          const expectedStatus = git(repo, "status", "--porcelain=v1", "--untracked-files=all");
          if (change === "merge") expect(expectedStatus).toBe("");
          yield* reservation.release;
          view = yield* waitFor(service, (next) => {
            const wave = waveIn(next, ready.waveId);
            return (
              wave.arena.publishedId === second.id ||
              wave.publishOutcome === "patch_kept" ||
              wave.waitReasons.includes("parent_busy")
            );
          });
          expect(waveIn(view, ready.waveId).arena.publishedId).toBe(first.id);
          if (change === "merge") {
            expect(waveIn(view, ready.waveId).waitReasons).toContain("parent_busy");
            expect(git(repo, "rev-parse", "MERGE_HEAD")).toBe(second.repositories[0]!.sealedSha);
          } else expect(waveIn(view, ready.waveId).publishOutcome).toBe("patch_kept");
          expect(git(repo, "symbolic-ref", "HEAD")).toBe(expectedBranch);
          expect(git(repo, "rev-parse", "HEAD")).toBe(expectedHead);
          expect(git(repo, "write-tree")).toBe(expectedIndex);
          expect(git(repo, "status", "--porcelain=v1", "--untracked-files=all")).toBe(
            expectedStatus,
          );
          if (change !== "rewound")
            expect(NodeFS.readFileSync(NodePath.join(repo, "choice.txt"), "utf8")).toBe("1\n");
          else expect(NodeFS.existsSync(NodePath.join(repo, "choice.txt"))).toBe(false);
          if (change === "dirty" || change === "staged") {
            expect(NodeFS.readFileSync(NodePath.join(repo, "shared.txt"), "utf8")).toBe(
              "preserve edit\n",
            );
          } else if (change === "untracked") {
            expect(NodeFS.readFileSync(NodePath.join(repo, "untracked.txt"), "utf8")).toBe(
              "preserve untracked\n",
            );
          } else if (change === "advanced")
            expect(NodeFS.readFileSync(NodePath.join(repo, "external.txt"), "utf8")).toBe(
              "external commit\n",
            );
          for (const candidate of [first, second])
            expect(git(repo, "rev-parse", candidate.repositories[0]!.ref)).toBe(
              candidate.repositories[0]!.sealedSha,
            );
        }),
      fixtureOptions,
    ),
);
