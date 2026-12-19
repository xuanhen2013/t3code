import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId, type TeamNodeState, type TeamSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as TeamRecovery from "./TeamRecovery.ts";
import * as TeamStore from "./TeamStore.ts";

const threadId = ThreadId.make("thread:team-recovery");
const teamId = "team-recovery";
const now = "2026-11-01T00:00:00.000Z";

const runningWorker: TeamNodeState = {
  status: "running",
  childThreadId: ThreadId.make("thread:worker"),
  resolvedModel: null,
  basedOnReqVersion: 1,
  stale: false,
  attempt: 1,
  reworkCount: 0,
  startedAt: now,
  completedAt: null,
};

const makeRun = (): TeamSnapshot => ({
  teamId,
  parentThreadId: threadId,
  projectId: ProjectId.make("project:team-recovery"),
  status: "running",
  reqVersion: 1,
  revision: 1,
  seq: 0,
  ledger: {
    reqVersion: 1,
    goal: "Ship the feature",
    constraints: {},
    contracts: {},
    facts: {},
    stepArtifacts: {},
    amendments: [],
  },
  dag: {
    phases: [
      {
        id: "build",
        title: "Build",
        nodes: [
          {
            id: "worker",
            kind: "agent",
            title: "Implement",
            capability: "coder",
            task: "Implement the feature",
            isolation: "worktree",
            dependsOn: [],
          },
        ],
      },
    ],
  },
  nodeStates: { worker: runningWorker },
  pendingWorkerRequests: [],
  pendingActions: [],
  integration: null,
  afterTurnItemId: null,
  anchorRunId: null,
  createdAt: now,
  completedAt: null,
});

const runtime: TeamRecovery.TeamContext = {
  root: "/test/repo",
  checkouts: [],
  grants: [],
  workers: {},
  conflict: null,
  resolverAttempts: 0,
  finishRequested: false,
  milestones: [],
  approvedScripts: {},
  changes: [],
};

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-recovery-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

const withStore = <A, E, R>(program: Effect.Effect<A, E, R | TeamStore.TeamStore>) =>
  program.pipe(Effect.provide(TeamStore.layer), Effect.scoped);

describe("team recovery", () => {
  it("reconciles only the current worker attempt and checks an already-run gate", () => {
    const run = makeRun();
    expect(TeamRecovery.recoveryAction(run, "worker", "worker", 1)).toBe("reconcile-worker");
    expect(TeamRecovery.recoveryAction(run, "worker", "worker", 0)).toBe("discard");
    expect(TeamRecovery.recoveryAction(run, "worker", "missing", 1)).toBe("discard");
    expect(
      TeamRecovery.recoveryAction(
        {
          ...run,
          nodeStates: {
            worker: {
              ...runningWorker,
              gate: { artifactId: "gate-report", outputBytes: 10, tailPreview: "passed" },
            },
          },
        },
        "gate",
        "worker",
        1,
      ),
    ).toBe("check-gate");
    expect(TeamRecovery.recoveryAction(run, "gate", "worker", 1)).toBe("replay");
    expect(
      TeamRecovery.recoveryAction({ ...run, status: "cancelled" }, "worker", "worker", 1),
    ).toBe("discard");
    expect(TeamRecovery.recoveryAction({ ...run, status: "cancelled" }, "archive")).toBe("archive");
  });

  it.effect("recovers persisted context and effects once across repeated store restarts", () =>
    Effect.gen(function* () {
      const initialEffect = {
        effectId: "worker:1",
        kind: "worker",
        payload: { nodeId: "worker", attempt: 1 },
      };
      const followupEffect = {
        effectId: "gate:1",
        kind: "gate",
        payload: { nodeId: "worker", attempt: 1 },
      };
      const doneWorker: TeamNodeState = {
        ...runningWorker,
        status: "succeeded",
        completedAt: now,
        output: { status: "success", basedOnReqVersion: 1, summary: "Done" },
      };
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          yield* store.createRun({
            snapshot: makeRun(),
            runtime,
            requestId: "start",
            effects: [initialEffect],
          });
        }),
      );

      const receipt = yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          expect(yield* store.recoverable).toEqual([{ threadId, teamId }]);
          expect(yield* store.readContext(teamId)).toEqual(runtime);
          expect(yield* store.listPendingEffects(teamId)).toEqual([initialEffect]);
          const restored = yield* store.readRunDetail({ threadId, teamId });
          expect(restored).not.toBeNull();
          if (restored === null) throw new Error("Missing recovered run");
          expect(TeamRecovery.recoveryAction(restored, "worker", "worker", 1)).toBe(
            "reconcile-worker",
          );
          return yield* store.commit({
            threadId,
            teamId,
            requestId: "worker-finished:1",
            expectedRevision: restored.revision,
            expectedSeq: restored.seq,
            changes: { nodeStates: { worker: doneWorker } },
            completeEffectId: initialEffect.effectId,
            effects: [followupEffect],
          });
        }),
      );

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          expect(yield* store.listPendingEffects(teamId)).toEqual([followupEffect]);
          expect((yield* store.readRunDetail({ threadId, teamId }))?.nodeStates.worker).toEqual(
            doneWorker,
          );
          expect(
            yield* store.commit({
              threadId,
              teamId,
              requestId: "worker-finished:1",
              expectedRevision: 1,
              expectedSeq: 1,
              changes: { nodeStates: { worker: doneWorker } },
              completeEffectId: initialEffect.effectId,
              effects: [followupEffect],
            }),
          ).toEqual(receipt);
          expect(yield* store.listEventsAfterSeq({ threadId, teamId, afterSeq: 0 })).toHaveLength(
            2,
          );
          expect(yield* store.listPendingEffects(teamId)).toEqual([followupEffect]);
          yield* store.completeEffect({ teamId, effectId: followupEffect.effectId });
        }),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          expect(yield* store.listPendingEffects(teamId)).toEqual([]);
          expect(yield* store.recoverable).toEqual([{ threadId, teamId }]);
          expect((yield* store.readRunDetail({ threadId, teamId }))?.nodeStates.worker).toEqual(
            doneWorker,
          );
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps a cancelled run terminal when a late worker result arrives after restart", () =>
    Effect.gen(function* () {
      const workerEffect = {
        effectId: "worker:1",
        kind: "worker",
        payload: { nodeId: "worker", attempt: 1 },
      };
      const archiveEffect = { effectId: "archive", kind: "archive", payload: {} };
      const cancelledWorker: TeamNodeState = {
        ...runningWorker,
        status: "cancelled",
        completedAt: now,
      };
      const cancellation = yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          const started = yield* store.createRun({
            snapshot: makeRun(),
            runtime,
            requestId: "start",
            effects: [workerEffect],
          });
          return yield* store.commit({
            threadId,
            teamId,
            expectedRevision: started.revision,
            requestId: "cancel",
            changes: {
              status: "cancelled",
              nodeStates: { worker: cancelledWorker },
              completedAt: now,
            },
            effects: [archiveEffect],
          });
        }),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          expect(yield* store.recoverable).toEqual([{ threadId, teamId }]);
          const restored = yield* store.readRunDetail({ threadId, teamId });
          expect(restored?.status).toBe("cancelled");
          expect(restored?.nodeStates.worker).toEqual(cancelledWorker);
          if (restored === null) throw new Error("Missing cancelled run");
          expect(TeamRecovery.recoveryAction(restored, "worker", "worker", 1)).toBe("discard");
          expect(TeamRecovery.recoveryAction(restored, "archive")).toBe("archive");
          const resultState: TeamNodeState = {
            ...runningWorker,
            status: "succeeded",
            completedAt: now,
          };
          for (const [index, changes] of [
            { nodeStates: { worker: resultState } },
            { status: "running" as const, nodeStates: { worker: resultState } },
          ].entries()) {
            const late = yield* Effect.flip(
              store.commit({
                threadId,
                teamId,
                requestId: `late-worker-result:${index}`,
                expectedRevision: cancellation.revision,
                changes,
                effects: [{ effectId: "late-followup", kind: "gate", payload: {} }],
              }),
            );
            expect(late).toMatchObject({ _tag: "TeamStoreError", reason: "invalid_state" });
          }
          expect(yield* store.readRunDetail({ threadId, teamId })).toEqual(restored);
          expect(yield* store.listEventsAfterSeq({ threadId, teamId, afterSeq: 0 })).toHaveLength(
            2,
          );
          expect(yield* store.listPendingEffects(teamId)).toEqual([workerEffect, archiveEffect]);
          yield* store.completeEffect({ teamId, effectId: workerEffect.effectId });
          yield* store.completeEffect({ teamId, effectId: archiveEffect.effectId });
          expect(yield* store.recoverable).toEqual([]);
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );
});
