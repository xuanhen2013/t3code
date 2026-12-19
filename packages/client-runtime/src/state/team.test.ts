import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type AuthSessionState,
  type ScopedThreadRef,
  type ServerConfig,
  type TeamCommandInput,
  type TeamEvent,
  type TeamFrame,
  type TeamGetInput,
  type TeamHistoryInput,
  type TeamNodeState,
  type TeamProposal,
  type TeamReadArtifactInput,
  type TeamReadArtifactResult,
  type TeamRespondInput,
  type TeamRunStatus,
  type TeamSnapshot,
  type TeamStartInput,
  type TeamSubscribeInput,
  type TeamThreadAnchor,
  type TeamThreadState,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import { appendTeamArtifact } from "../team.ts";
import { createTeamAtoms, foldTeamFrame } from "./team.ts";

const parentThreadId = ThreadId.make("parent-thread");
const projectId = ProjectId.make("project");
const createdAt = "2026-11-01T00:00:00.000Z";
const completedAt = "2026-11-01T01:00:00.000Z";

const node = (status: TeamNodeState["status"]): TeamNodeState => ({
  status,
  childThreadId: null,
  resolvedModel: null,
  basedOnReqVersion: 1,
  stale: false,
  attempt: 0,
  reworkCount: 0,
  startedAt: null,
  completedAt: null,
});

const run = (seq: number, teamId = "team-a"): TeamSnapshot => ({
  teamId,
  parentThreadId,
  projectId,
  afterTurnItemId: null,
  anchorRunId: null,
  createdAt,
  completedAt: null,
  reqVersion: 1,
  revision: 1,
  seq,
  status: "running",
  ledger: {
    reqVersion: 1,
    goal: "Ship the feature",
    constraints: {},
    contracts: {},
    facts: {},
    stepArtifacts: {},
    amendments: [],
  },
  dag: { phases: [] },
  nodeStates: { build: node("pending"), obsolete: node("pending"), keep: node("pending") },
  pendingWorkerRequests: [],
  pendingActions: [],
  integration: null,
});

const proposal: TeamProposal = {
  proposalId: "proposal-a",
  parentThreadId,
  afterTurnItemId: null,
  anchorRunId: null,
  createdAt,
  status: "pending",
  goal: "Ship the feature",
  reason: "Independent work",
  suggestedCapabilities: [],
  estimatedPhases: 1,
};

const empty: TeamThreadState = { proposals: [], archivedRuns: [] };
const delta = (event: TeamEvent): TeamFrame => ({ type: "delta", event });
const snapshot = (seq: number, state: TeamThreadState): TeamFrame => ({
  type: "snapshot",
  seq,
  state,
});

describe("foldTeamFrame", () => {
  it("folds proposal, start and changed deltas without losing untouched nodes", () => {
    const initial = foldTeamFrame(null, snapshot(10, empty));
    const proposed = foldTeamFrame(
      initial,
      delta({ type: "proposal", parentThreadId, seq: 11, proposal }),
    );
    const accepted = { ...proposal, status: "accepted" as const, teamId: "team-a" };
    const withAccepted = foldTeamFrame(
      proposed,
      delta({ type: "proposal", parentThreadId, seq: 12, proposal: accepted }),
    );
    const startedRun = run(13);
    const started = foldTeamFrame(
      withAccepted,
      delta({ type: "started", parentThreadId, seq: 13, snapshot: startedRun }),
    );
    const changed = foldTeamFrame(
      started,
      delta({
        type: "changed",
        parentThreadId,
        teamId: "team-a",
        seq: 14,
        revision: 2,
        reqVersion: 1,
        status: "paused",
        changes: { status: "paused", nodeStates: { build: node("running"), obsolete: null } },
      }),
    );

    expect(changed).toEqual({
      seq: 14,
      state: {
        proposals: [accepted],
        archivedRuns: [],
        activeRun: {
          ...startedRun,
          seq: 14,
          revision: 2,
          status: "paused",
          nodeStates: { build: node("running"), keep: node("pending") },
        },
      },
    });
    expect(startedRun.nodeStates).toEqual({
      build: node("pending"),
      obsolete: node("pending"),
      keep: node("pending"),
    });
  });

  it("ignores stale frames, applies authoritative snapshots, and resets after a missing delta", () => {
    const originalRun = run(10);
    const gate = {
      ...node("running"),
      gate: { artifactId: "gate-log", outputBytes: 13, tailPreview: "secret-output" },
    };
    const unredacted = { ...originalRun, nodeStates: { ...originalRun.nodeStates, build: gate } };
    const redacted = {
      ...unredacted,
      nodeStates: {
        ...unredacted.nodeStates,
        build: { ...gate, gate: { ...gate.gate, tailPreview: "" } },
      },
    };
    const current = foldTeamFrame(null, snapshot(10, { ...empty, activeRun: unredacted }));
    const index: TeamFrame = {
      type: "index",
      anchors: [
        {
          parentThreadId: ThreadId.make("unrelated-thread"),
          activeTeamId: "unrelated-team",
          hasPendingProposal: false,
          proposalAnchors: [],
          summaryAnchors: [],
        },
      ],
    };
    const event = (seq: number): TeamFrame =>
      delta({ type: "proposal", parentThreadId, seq, proposal });

    expect(foldTeamFrame(null, index)).toBeNull();
    expect(foldTeamFrame(null, event(1))).toBeNull();
    expect(foldTeamFrame(current, index)).toBe(current);
    expect(foldTeamFrame(current, event(9))).toBe(current);
    expect(foldTeamFrame(current, event(10))).toBe(current);
    expect(foldTeamFrame(current, snapshot(9, empty))).toBe(current);
    expect(foldTeamFrame(current, snapshot(10, { ...empty, activeRun: redacted }))).toEqual({
      seq: 10,
      state: { ...empty, activeRun: redacted },
    });
    expect(foldTeamFrame(current, { type: "reset", seq: 9, state: empty })).toBe(current);
    expect(foldTeamFrame(current, { type: "reset", seq: 10, state: empty })).toEqual({
      seq: 10,
      state: empty,
    });
    expect(foldTeamFrame(current, snapshot(11, empty))).toEqual({ seq: 11, state: empty });
    expect(foldTeamFrame(current, { type: "reset", seq: 12, state: empty })).toEqual({
      seq: 12,
      state: empty,
    });

    const gap = foldTeamFrame(current, event(12));
    expect(gap).toBeNull();
    const recoveredState = { ...empty, proposals: [proposal] };
    const recovered = foldTeamFrame(gap, { type: "reset", seq: 12, state: recoveredState });
    expect(recovered).toEqual({ seq: 12, state: recoveredState });
    const updatedProposal = { ...proposal, status: "declined" as const };
    expect(
      foldTeamFrame(
        recovered,
        delta({ type: "proposal", parentThreadId, seq: 13, proposal: updatedProposal }),
      ),
    ).toEqual({ seq: 13, state: { ...empty, proposals: [updatedProposal] } });
  });

  it.each<TeamRunStatus>(["completed", "cancelled", "failed"])(
    "moves a %s run into the archive while retaining older summaries",
    (status) => {
      const older = {
        teamId: "team-old",
        parentThreadId,
        projectId,
        afterTurnItemId: null,
        anchorRunId: null,
        createdAt: "2026-10-01T00:00:00.000Z",
        completedAt: "2026-10-01T01:00:00.000Z",
        reqVersion: 1,
        revision: 1,
        seq: 3,
        status: "completed" as const,
        goal: "Previous work",
      };
      const activeRun = run(10);
      const initial = foldTeamFrame(
        null,
        snapshot(10, { activeRun, proposals: [proposal], archivedRuns: [older] }),
      );
      const terminal = delta({
        type: "changed",
        parentThreadId,
        teamId: activeRun.teamId,
        seq: 11,
        revision: 2,
        reqVersion: 1,
        status,
        changes: { status, completedAt, publishOutcome: "patch_kept" },
      });
      const archived = foldTeamFrame(initial, terminal);

      expect(archived).toEqual({
        seq: 11,
        state: {
          proposals: [proposal],
          archivedRuns: [
            {
              teamId: activeRun.teamId,
              parentThreadId,
              projectId,
              afterTurnItemId: null,
              anchorRunId: null,
              createdAt,
              completedAt,
              reqVersion: 1,
              revision: 2,
              seq: 11,
              status,
              goal: activeRun.ledger.goal,
              publishOutcome: "patch_kept",
            },
            older,
          ],
        },
      });
      expect(foldTeamFrame(archived, terminal)).toBe(archived);
      const next = foldTeamFrame(
        archived,
        delta({ type: "started", parentThreadId, seq: 12, snapshot: run(12, "team-b") }),
      );
      expect(next?.state.activeRun?.teamId).toBe("team-b");
      expect(next?.state.archivedRuns.map(({ teamId }) => teamId)).toEqual(["team-a", "team-old"]);
    },
  );
});

const environmentA = EnvironmentId.make("environment-a");
const environmentB = EnvironmentId.make("environment-b");

const anchor = (threadId: ThreadId): TeamThreadAnchor => ({
  parentThreadId: threadId,
  activeTeamId: "team-a",
  hasPendingProposal: false,
  proposalAnchors: [],
  summaryAnchors: [],
});

const indexFrame = (...threadIds: ThreadId[]): TeamFrame => ({
  type: "index",
  anchors: threadIds.map(anchor),
});

const artifactPage = (
  byteOffset: number,
  nextByteOffset: number,
  text: string,
): TeamReadArtifactResult => ({
  teamId: "team-a",
  artifactId: "report-a",
  kind: "reports",
  text,
  byteOffset,
  nextByteOffset,
  totalBytes: 13,
  eof: nextByteOffset === 13,
});

interface TeamSubscription {
  readonly environmentId: EnvironmentId;
  readonly input: TeamSubscribeInput;
  readonly frames: Queue.Queue<TeamFrame>;
  readonly stopped: Deferred.Deferred<void>;
}

const makeTeamHarness = Effect.fn("TestTeam.makeHarness")(function* () {
  const opened = yield* Queue.unbounded<TeamSubscription>();
  const subscriptions: Array<{ environmentId: EnvironmentId; input: TeamSubscribeInput }> = [];
  const calls: Array<{ environmentId: EnvironmentId; method: string; input: unknown }> = [];
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();

  for (const environmentId of [environmentA, environmentB]) {
    const target = new PrimaryConnectionTarget({
      environmentId,
      label: environmentId,
      httpBaseUrl: `https://${environmentId}.example.test`,
      wsBaseUrl: `wss://${environmentId}.example.test`,
    });
    const record = <A>(method: string, input: unknown, result: A) =>
      Effect.sync(() => {
        calls.push({ environmentId, method, input });
        return result;
      });
    const client = {
      [WS_METHODS.teamSubscribe]: (input: TeamSubscribeInput) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const frames = yield* Queue.unbounded<TeamFrame>();
            const stopped = yield* Deferred.make<void>();
            yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
            subscriptions.push({ environmentId, input });
            yield* Queue.offer(opened, { environmentId, input, frames, stopped });
            return Stream.fromQueue(frames);
          }),
        ),
      [WS_METHODS.teamGet]: (input: TeamGetInput) => record(WS_METHODS.teamGet, input, empty),
      [WS_METHODS.teamHistory]: (input: TeamHistoryInput) =>
        record(WS_METHODS.teamHistory, input, {
          teamId: input.teamId,
          parentThreadId: input.threadId,
          attempts: [],
          events: [],
        }),
      [WS_METHODS.teamReadArtifact]: (input: TeamReadArtifactInput) =>
        record(
          WS_METHODS.teamReadArtifact,
          input,
          input.byteOffset === 4 ? artifactPage(4, 13, "résumé\n") : artifactPage(0, 4, "abc\n"),
        ),
      [WS_METHODS.teamStart]: (input: TeamStartInput) =>
        record(WS_METHODS.teamStart, input, { teamId: "team-a", revision: 1, seq: 1 }),
      [WS_METHODS.teamRespond]: (input: TeamRespondInput) =>
        record(WS_METHODS.teamRespond, input, { teamId: "team-a", status: "accepted" as const }),
      [WS_METHODS.teamCommand]: (input: TeamCommandInput) =>
        record(WS_METHODS.teamCommand, input, { status: "paused" as const, revision: 2, seq: 2 }),
    } as unknown as RpcSession["client"];
    const session = { client } as RpcSession;
    supervisors.set(
      environmentId,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        session: yield* SubscriptionRef.make(Option.some(session)),
        prepared: yield* SubscriptionRef.make(
          Option.some({
            environmentId,
            label: target.label,
            httpBaseUrl: target.httpBaseUrl,
            socketUrl: `${target.wsBaseUrl}/ws`,
            httpAuthorization: { _tag: "Bearer" as const, token: "test-token" },
            target,
          }),
        ),
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    );
  }

  const supervisorFor = (environmentId: EnvironmentId) => {
    const supervisor = supervisors.get(environmentId);
    if (!supervisor) throw new Error(`Missing test environment: ${environmentId}`);
    return supervisor;
  };
  const environment = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (environmentId, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisorFor(environmentId),
      ),
    followStream: (environmentId, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisorFor(environmentId),
      ),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const sessionState = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3_session",
    },
    scopes: ["orchestration:read", "orchestration:operate"],
  } satisfies AuthSessionState;
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environment),
      RpcHttp.layerRemoteHttpClient(() => Promise.resolve(Response.json(sessionState))),
    ),
  );
  const configs = Atom.family((_environmentId: EnvironmentId) =>
    Atom.make<ServerConfig | null>(null),
  );
  const atoms = createTeamAtoms(runtime, configs);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
  const observeThread = (ref: ScopedThreadRef, values: Queue.Queue<TeamThreadState>) =>
    registry.subscribe(atoms.threadAtom(ref), (result) => {
      if (result != null && AsyncResult.isSuccess(result)) Queue.offerUnsafe(values, result.value);
    });
  const reconnect = (environmentId: EnvironmentId) =>
    SubscriptionRef.update(
      supervisorFor(environmentId).session,
      Option.map((session) => ({ ...session })),
    );
  return { atoms, calls, configs, opened, observeThread, reconnect, registry, subscriptions };
});

describe("team atoms", () => {
  it.effect("opens no per-thread RPC for unsupported servers or unindexed threads", () =>
    Effect.gen(function* () {
      const h = yield* makeTeamHarness();
      const refA = { environmentId: environmentA, threadId: parentThreadId };
      const refB = { environmentId: environmentB, threadId: parentThreadId };
      const valuesA = yield* Queue.unbounded<TeamThreadState>();
      const valuesB = yield* Queue.unbounded<TeamThreadState>();
      h.observeThread(refA, valuesA);
      h.observeThread(refB, valuesB);
      expect(h.registry.get(h.atoms.threadAtom(null))).toBeNull();
      h.registry.set(h.configs(environmentA), {} as ServerConfig);
      expect(h.registry.get(h.atoms.indexAtom(environmentA))).toBeNull();
      expect(h.registry.get(h.atoms.threadAtom(refA))).toBeNull();

      const indexBValues = yield* Queue.unbounded<ReadonlyMap<ThreadId, TeamThreadAnchor>>();
      h.registry.subscribe(h.atoms.indexAtom(environmentB), (value) => {
        if (value != null) Queue.offerUnsafe(indexBValues, value);
      });
      h.registry.set(h.configs(environmentB), { teamProtocolVersion: 1 } as ServerConfig);
      const indexB = yield* Queue.take(h.opened);
      expect(indexB).toMatchObject({ environmentId: environmentB, input: {} });
      expect(h.registry.get(h.atoms.indexAtom(environmentB))).toBeUndefined();
      expect(h.registry.get(h.atoms.threadAtom(refB))).toBeUndefined();
      yield* Queue.offer(indexB.frames, indexFrame());
      expect((yield* Queue.take(indexBValues)).size).toBe(0);
      expect(h.registry.get(h.atoms.threadAtom(refB))).toBeNull();
      expect(h.subscriptions).toEqual([{ environmentId: environmentB, input: {} }]);
      expect(h.calls).toEqual([]);

      h.registry.set(h.configs(environmentA), { teamProtocolVersion: 1 } as ServerConfig);
      const indexA = yield* Queue.take(h.opened);
      expect(indexA).toMatchObject({ environmentId: environmentA, input: {} });
      yield* Queue.offer(indexA.frames, indexFrame(parentThreadId));
      const threadA = yield* Queue.take(h.opened);
      expect(threadA).toMatchObject({
        environmentId: environmentA,
        input: { threadId: parentThreadId },
      });
      expect(h.registry.get(h.atoms.threadAtom(refA))?._tag).toBe("Initial");
      yield* Queue.offer(threadA.frames, snapshot(1, empty));
      expect(yield* Queue.take(valuesA)).toEqual(empty);
      expect(h.registry.get(h.atoms.threadAtom(refA))?._tag).toBe("Success");
      expect(h.registry.get(h.atoms.threadAtom(refB))).toBeNull();
      expect(h.subscriptions).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("keeps the same thread ID isolated between environments", () =>
    Effect.gen(function* () {
      const h = yield* makeTeamHarness();
      const refA = { environmentId: environmentA, threadId: parentThreadId };
      const refB = { environmentId: environmentB, threadId: parentThreadId };
      const valuesA = yield* Queue.unbounded<TeamThreadState>();
      const valuesB = yield* Queue.unbounded<TeamThreadState>();
      h.observeThread(refA, valuesA);
      h.observeThread(refB, valuesB);

      h.registry.set(h.configs(environmentA), { teamProtocolVersion: 1 } as ServerConfig);
      const indexA = yield* Queue.take(h.opened);
      yield* Queue.offer(indexA.frames, indexFrame(parentThreadId));
      const threadA = yield* Queue.take(h.opened);
      const stateA = { ...empty, proposals: [{ ...proposal, goal: "Environment A" }] };
      yield* Queue.offer(threadA.frames, snapshot(1, stateA));
      expect(yield* Queue.take(valuesA)).toEqual(stateA);

      h.registry.set(h.configs(environmentB), { teamProtocolVersion: 1 } as ServerConfig);
      const indexB = yield* Queue.take(h.opened);
      yield* Queue.offer(indexB.frames, indexFrame(parentThreadId));
      const threadB = yield* Queue.take(h.opened);
      const stateB = { ...empty, proposals: [{ ...proposal, goal: "Environment B" }] };
      yield* Queue.offer(threadB.frames, snapshot(1, stateB));
      expect(yield* Queue.take(valuesB)).toEqual(stateB);

      const updatedA = { ...proposal, goal: "Updated A", status: "accepted" as const };
      yield* Queue.offer(
        threadA.frames,
        delta({ type: "proposal", parentThreadId, seq: 2, proposal: updatedA }),
      );
      expect(yield* Queue.take(valuesA)).toEqual({ ...empty, proposals: [updatedA] });
      const currentB = h.registry.get(h.atoms.threadAtom(refB));
      expect(currentB != null && AsyncResult.isSuccess(currentB) && currentB.value).toEqual(stateB);
      expect(h.subscriptions).toEqual([
        { environmentId: environmentA, input: {} },
        { environmentId: environmentA, input: { threadId: parentThreadId } },
        { environmentId: environmentB, input: {} },
        { environmentId: environmentB, input: { threadId: parentThreadId } },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect("does not resubscribe after the server stops advertising team support", () =>
    Effect.gen(function* () {
      const h = yield* makeTeamHarness();
      const values = yield* Queue.unbounded<TeamThreadState>();
      const ref = { environmentId: environmentA, threadId: parentThreadId };
      h.observeThread(ref, values);
      h.registry.set(h.configs(environmentA), { teamProtocolVersion: 1 } as ServerConfig);
      const indexA = yield* Queue.take(h.opened);
      yield* Queue.offer(indexA.frames, indexFrame(parentThreadId));
      const threadA = yield* Queue.take(h.opened);
      yield* Queue.offer(threadA.frames, snapshot(1, empty));
      yield* Queue.take(values);

      h.registry.set(h.configs(environmentA), {} as ServerConfig);
      expect(h.registry.get(h.atoms.threadAtom(ref))).toBeNull();
      yield* Deferred.await(threadA.stopped);
      yield* h.reconnect(environmentA);
      yield* Deferred.await(indexA.stopped);

      const indexBValues = yield* Queue.unbounded<ReadonlyMap<ThreadId, TeamThreadAnchor>>();
      h.registry.subscribe(h.atoms.indexAtom(environmentB), (value) => {
        if (value != null) Queue.offerUnsafe(indexBValues, value);
      });
      h.registry.set(h.configs(environmentB), { teamProtocolVersion: 1 } as ServerConfig);
      const indexB = Option.getOrThrow(
        yield* Stream.fromQueue(h.opened).pipe(
          Stream.filter(({ environmentId }) => environmentId === environmentB),
          Stream.runHead,
        ),
      );
      yield* Queue.offer(indexB.frames, indexFrame());
      yield* Queue.take(indexBValues);
      expect(h.subscriptions.filter(({ environmentId }) => environmentId === environmentA)).toEqual(
        [
          { environmentId: environmentA, input: {} },
          { environmentId: environmentA, input: { threadId: parentThreadId } },
        ],
      );
    }).pipe(Effect.scoped),
  );

  it.effect("resubscribes after a sequence gap and resumes only from a fresh snapshot", () =>
    Effect.gen(function* () {
      const h = yield* makeTeamHarness();
      const values = yield* Queue.unbounded<TeamThreadState>();
      h.observeThread({ environmentId: environmentA, threadId: parentThreadId }, values);
      h.registry.set(h.configs(environmentA), { teamProtocolVersion: 1 } as ServerConfig);
      const index = yield* Queue.take(h.opened);
      yield* Queue.offer(index.frames, indexFrame(parentThreadId));
      const first = yield* Queue.take(h.opened);
      yield* Queue.offer(first.frames, snapshot(10, empty));
      expect(yield* Queue.take(values)).toEqual(empty);

      yield* Queue.offer(
        first.frames,
        delta({ type: "proposal", parentThreadId, seq: 12, proposal }),
      );
      const restarted = yield* Queue.take(h.opened);
      yield* Deferred.await(first.stopped);
      expect(restarted).toMatchObject({
        environmentId: environmentA,
        input: { threadId: parentThreadId },
      });
      const recovered = { ...empty, proposals: [proposal] };
      const declined = { ...proposal, status: "declined" as const };
      yield* Queue.offer(
        restarted.frames,
        delta({ type: "proposal", parentThreadId, seq: 13, proposal: declined }),
      );
      yield* Queue.offer(restarted.frames, { type: "reset", seq: 12, state: recovered });
      expect(yield* Queue.take(values)).toEqual(recovered);
      yield* Queue.offer(
        restarted.frames,
        delta({ type: "proposal", parentThreadId, seq: 13, proposal: declined }),
      );
      expect(yield* Queue.take(values)).toEqual({ ...empty, proposals: [declined] });
      expect(h.subscriptions).toHaveLength(3);
    }).pipe(Effect.scoped),
  );

  it.effect("applies a same-sequence redacted snapshot when the session reconnects", () =>
    Effect.gen(function* () {
      const h = yield* makeTeamHarness();
      const values = yield* Queue.unbounded<TeamThreadState>();
      h.observeThread({ environmentId: environmentA, threadId: parentThreadId }, values);
      h.registry.set(h.configs(environmentA), { teamProtocolVersion: 1 } as ServerConfig);
      const index = yield* Queue.take(h.opened);
      yield* Queue.offer(index.frames, indexFrame(parentThreadId));
      const thread = yield* Queue.take(h.opened);
      const originalRun = run(10);
      const gate = {
        ...node("running"),
        gate: { artifactId: "gate-log", outputBytes: 13, tailPreview: "secret-output" },
      };
      const activeRun = { ...originalRun, nodeStates: { ...originalRun.nodeStates, build: gate } };
      yield* Queue.offer(thread.frames, snapshot(10, { ...empty, activeRun }));
      expect((yield* Queue.take(values)).activeRun?.nodeStates.build?.gate?.tailPreview).toBe(
        "secret-output",
      );

      yield* h.reconnect(environmentA);
      const reopened = [yield* Queue.take(h.opened), yield* Queue.take(h.opened)];
      const newIndex = reopened.find(({ input }) => input.threadId === undefined);
      const newThread = reopened.find(({ input }) => input.threadId === parentThreadId);
      if (!newIndex || !newThread) throw new Error("Expected both team subscriptions to reopen");
      yield* Deferred.await(index.stopped);
      yield* Deferred.await(thread.stopped);
      yield* Queue.offer(newIndex.frames, indexFrame(parentThreadId));
      const redacted = {
        ...activeRun,
        nodeStates: {
          ...activeRun.nodeStates,
          build: { ...gate, gate: { ...gate.gate, tailPreview: "" } },
        },
      };
      yield* Queue.offer(newThread.frames, snapshot(10, { ...empty, activeRun: redacted }));
      expect((yield* Queue.take(values)).activeRun?.nodeStates.build?.gate?.tailPreview).toBe("");
    }).pipe(Effect.scoped),
  );

  it.effect("loads archived state and artifact pages only when their commands run", () =>
    Effect.gen(function* () {
      const h = yield* makeTeamHarness();
      const values = yield* Queue.unbounded<TeamThreadState>();
      h.observeThread({ environmentId: environmentA, threadId: parentThreadId }, values);
      h.registry.set(h.configs(environmentA), { teamProtocolVersion: 1 } as ServerConfig);
      const index = yield* Queue.take(h.opened);
      yield* Queue.offer(index.frames, indexFrame(parentThreadId));
      const thread = yield* Queue.take(h.opened);
      yield* Queue.offer(thread.frames, snapshot(1, empty));
      yield* Queue.take(values);
      expect(h.calls).toEqual([]);

      const getInput = { threadId: parentThreadId, teamId: "team-old", limit: 20 };
      expect(
        yield* h.atoms.get.run(h.registry, { environmentId: environmentA, input: getInput }),
      ).toEqual(empty);
      const historyInput = { threadId: parentThreadId, teamId: "team-old" };
      expect(
        yield* h.atoms.history.run(h.registry, {
          environmentId: environmentA,
          input: historyInput,
        }),
      ).toEqual({ teamId: "team-old", parentThreadId, attempts: [], events: [] });
      const firstInput = { teamId: "team-a", artifactId: "report-a", byteOffset: 0, byteLimit: 4 };
      const firstPage = yield* h.atoms.readArtifact.run(h.registry, {
        environmentId: environmentA,
        input: firstInput,
      });
      const firstLog = appendTeamArtifact({ text: "", nextByteOffset: 0 }, firstPage);
      const secondInput = { ...firstInput, byteOffset: firstLog.nextByteOffset, byteLimit: 9 };
      const secondPage = yield* h.atoms.readArtifact.run(h.registry, {
        environmentId: environmentA,
        input: secondInput,
      });
      const complete = appendTeamArtifact(firstLog, secondPage);
      expect(complete).toEqual({ text: "abc\nrésumé\n", nextByteOffset: 13 });
      expect(appendTeamArtifact(complete, secondPage)).toBe(complete);
      expect(appendTeamArtifact(firstLog, artifactPage(5, 13, "bad page"))).toBe(firstLog);
      expect(appendTeamArtifact(complete, artifactPage(13, 13, ""))).toBe(complete);
      expect(h.calls).toEqual([
        { environmentId: environmentA, method: WS_METHODS.teamGet, input: getInput },
        { environmentId: environmentA, method: WS_METHODS.teamHistory, input: historyInput },
        { environmentId: environmentA, method: WS_METHODS.teamReadArtifact, input: firstInput },
        { environmentId: environmentA, method: WS_METHODS.teamReadArtifact, input: secondInput },
      ]);

      const startInput = { threadId: parentThreadId, requestId: "start-1", goal: "Ship" };
      const respondInput = {
        threadId: parentThreadId,
        requestId: "respond-1",
        proposalId: "proposal-a",
        decision: "accept" as const,
      };
      const commandInput = {
        threadId: parentThreadId,
        teamId: "team-a",
        requestId: "command-1",
        expectedRevision: 1,
        command: { type: "pause" as const },
      };
      yield* h.atoms.start.run(h.registry, { environmentId: environmentA, input: startInput });
      yield* h.atoms.respond.run(h.registry, { environmentId: environmentA, input: respondInput });
      yield* h.atoms.command.run(h.registry, { environmentId: environmentA, input: commandInput });
      expect(h.calls.slice(-3)).toEqual([
        { environmentId: environmentA, method: WS_METHODS.teamStart, input: startInput },
        { environmentId: environmentA, method: WS_METHODS.teamRespond, input: respondInput },
        { environmentId: environmentA, method: WS_METHODS.teamCommand, input: commandInput },
      ]);
    }).pipe(Effect.scoped),
  );
});
