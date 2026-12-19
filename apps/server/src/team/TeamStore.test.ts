import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ProviderInstanceId,
  RunId,
  ThreadId,
  TurnItemId,
  type TeamNodeState,
  type TeamProposal,
  type TeamSnapshot,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as TeamStore from "./TeamStore.ts";

const thread = ThreadId.make("parent-thread");
const otherThread = ThreadId.make("other-thread");
const createdAt = "2026-11-01T00:00:00.000Z";

const node: TeamNodeState = {
  status: "pending",
  childThreadId: null,
  resolvedModel: null,
  basedOnReqVersion: 1,
  stale: false,
  attempt: 0,
  reworkCount: 0,
  startedAt: null,
  completedAt: null,
};

const makeRun = (teamId: string, parentThreadId = thread, created = createdAt): TeamSnapshot => ({
  teamId,
  parentThreadId,
  projectId: ProjectId.make("project"),
  status: "planning",
  reqVersion: 1,
  revision: 1,
  seq: 0,
  ledger: {
    reqVersion: 1,
    goal: "Ship the feature",
    constraints: { platform: "desktop" },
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
            id: "implement",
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
  nodeStates: { implement: node },
  pendingWorkerRequests: [],
  pendingActions: [],
  integration: null,
  afterTurnItemId: TurnItemId.make(`item-${teamId}`),
  anchorRunId: RunId.make(`anchor-${teamId}`),
  createdAt: created,
  completedAt: null,
});

const makeProposal = (proposalId: string, parentThreadId = thread): TeamProposal => ({
  proposalId,
  parentThreadId,
  goal: "Ship the feature",
  reason: "Several independent tasks",
  suggestedCapabilities: ["coder", "tester"],
  estimatedPhases: 2,
  status: "pending",
  afterTurnItemId: TurnItemId.make(`item-${proposalId}`),
  anchorRunId: RunId.make(`anchor-${proposalId}`),
  createdAt,
});

const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

// Each call closes the store before the next one opens the same database.
const withStore = <A, E, R>(program: Effect.Effect<A, E, R | TeamStore.TeamStore>) =>
  program.pipe(Effect.provide(TeamStore.layer), Effect.scoped);

describe("TeamStore", () => {
  it.effect(
    "migrates its private database and keeps runs, proposals and receipts across reopen",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const teamDbPath = path.join(config.stateDir, "team-runs", "team.sqlite");
        yield* Effect.sync(() => {
          const db = new NodeSqlite.DatabaseSync(config.dbPath);
          try {
            db.exec("PRAGMA user_version = 73; CREATE TABLE main_marker (value TEXT NOT NULL)");
            db.prepare("INSERT INTO main_marker VALUES (?)").run("untouched");
          } finally {
            db.close();
          }
        });

        const snapshot = makeRun("run-persisted");
        const proposal = makeProposal("proposal-persisted");
        const { start, change } = yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            const start = yield* store.createRun({ snapshot, requestId: "start-persisted" });
            assert.equal(start.teamId, snapshot.teamId);
            assert.equal(start.revision, 1);
            assert.isAbove(start.seq, 0);
            assert.deepEqual(
              yield* store.createProposal({ proposal, clientRequestId: "propose" }),
              proposal,
            );
            const change = yield* store.commit({
              threadId: thread,
              teamId: snapshot.teamId,
              expectedRevision: 1,
              requestId: "start-work",
              changes: { status: "running" },
            });
            return { start, change };
          }),
        );

        const inspectDatabases = () => {
          const teamDb = new NodeSqlite.DatabaseSync(teamDbPath, { readOnly: true });
          const mainDb = new NodeSqlite.DatabaseSync(config.dbPath, { readOnly: true });
          try {
            return {
              version: Number(teamDb.prepare("PRAGMA user_version").get()?.["user_version"]),
              tables: teamDb
                .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
                .all()
                .map((row) => String(row["name"])),
              mainVersion: Number(mainDb.prepare("PRAGMA user_version").get()?.["user_version"]),
              marker: mainDb.prepare("SELECT value FROM main_marker").get()?.["value"],
            };
          } finally {
            teamDb.close();
            mainDb.close();
          }
        };
        const migrated = yield* Effect.sync(inspectDatabases);
        assert.equal(migrated.version, 2);
        expect(migrated.tables).toEqual(
          expect.arrayContaining([
            "team_runs",
            "team_proposals",
            "team_revisions",
            "team_attempts",
            "team_attempt_history",
            "team_timeline_events",
            "team_effects",
            "team_events",
            "team_artifacts",
          ]),
        );
        assert.equal(migrated.mainVersion, 73);
        assert.equal(migrated.marker, "untouched");

        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            const restored = yield* store.readRunDetail({
              threadId: thread,
              teamId: snapshot.teamId,
            });
            expect(restored).toMatchObject({
              teamId: snapshot.teamId,
              status: "running",
              reqVersion: 1,
              revision: change.revision,
              seq: change.seq,
              ledger: snapshot.ledger,
              dag: snapshot.dag,
              nodeStates: snapshot.nodeStates,
            });
            assert.isNull(
              yield* store.readRunDetail({ threadId: otherThread, teamId: snapshot.teamId }),
            );
            assert.deepEqual(
              yield* store.createRun({
                snapshot: makeRun("duplicate-run"),
                requestId: "start-persisted",
              }),
              start,
            );
            assert.isNull(
              yield* store.readRunDetail({ threadId: thread, teamId: "duplicate-run" }),
            );
            assert.deepEqual(
              yield* store.createProposal({
                proposal: makeProposal("duplicate-proposal"),
                clientRequestId: "propose",
              }),
              proposal,
            );
            assert.deepEqual(
              yield* store.commit({
                threadId: thread,
                teamId: snapshot.teamId,
                expectedRevision: 1,
                requestId: "start-work",
                changes: { status: "running" },
              }),
              change,
            );
            const state = yield* store.getThreadState({ threadId: thread });
            assert.deepEqual(state.proposals, [proposal]);
            assert.equal(state.activeRun?.teamId, snapshot.teamId);
          }),
        );
        assert.deepEqual(yield* Effect.sync(inspectDatabases), migrated);
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect.each([1, 2])(
    "upgrades a populated private v%s database without history exactly once",
    (version) =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const path = yield* Path.Path;
        const filename = path.join(config.stateDir, "team-runs", "team.sqlite");
        const snapshot = makeRun("legacy");
        const { teamId } = snapshot;
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            yield* store.createRun({ snapshot, requestId: "start" });
          }),
        );
        const db = new NodeSqlite.DatabaseSync(filename);
        try {
          db.exec("DROP TABLE team_attempt_history; DROP TABLE team_timeline_events");
          if (version === 1)
            db.exec("ALTER TABLE team_runs DROP COLUMN runtime_json; PRAGMA user_version = 1");
        } finally {
          db.close();
        }
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            expect((yield* store.getThreadState({ threadId: thread })).activeRun?.ledger).toEqual(
              snapshot.ledger,
            );
            expect(yield* store.readContext(teamId)).toBeNull();
            expect(yield* store.getRunHistory(teamId)).toMatchObject({ attempts: [], events: [] });
            yield* store.appendTimelineEvent(teamId, {
              at: createdAt,
              kind: "user_change_submitted",
              nodeId: null,
              reqVersion: 1,
              summary: "Change",
            });
          }),
        );
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            expect((yield* store.getRunHistory(teamId)).events).toMatchObject([
              { seq: 1, summary: "Change" },
            ]);
          }),
        );
        const upgraded = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
        try {
          expect(upgraded.prepare("PRAGMA user_version").get()?.["user_version"]).toBe(2);
        } finally {
          upgraded.close();
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "preserves attempts across resets and duplicate requests with independent ordered cursors",
    () =>
      Effect.gen(function* () {
        const snapshot = makeRun("history");
        const { teamId } = snapshot;
        const first = {
          ...node,
          status: "failed" as const,
          attempt: 1,
          startedAt: createdAt,
          completedAt: "2026-11-01T00:01:00.000Z",
          childThreadId: ThreadId.make("worker-one"),
          resolvedModel: { instanceId: ProviderInstanceId.make("codex"), model: "first" },
          output: { status: "failed" as const, summary: "Build failed", basedOnReqVersion: 1 },
        };
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            yield* store.createRun({ snapshot, requestId: "start" });
            const commit = (requestId: string, state: TeamNodeState) =>
              store.commit({
                threadId: thread,
                teamId,
                requestId,
                expectedRevision: 1,
                changes: { nodeStates: { implement: state } },
              });
            yield* commit("start-1", {
              ...node,
              status: "running",
              attempt: 1,
              startedAt: createdAt,
            });
            yield* commit("finish-1", first);
            const retry = { ...node, attempt: 1, reworkCount: 1 };
            yield* commit("retry", retry);
            yield* commit("retry", retry);
            const second = {
              ...retry,
              attempt: 2,
              startedAt: "2026-11-01T00:02:00.000Z",
              childThreadId: ThreadId.make("worker-two"),
            };
            yield* commit("start-2", { ...second, status: "running" });
            yield* commit("finish-2", {
              ...second,
              status: "succeeded",
              completedAt: "2026-11-01T00:03:00.000Z",
            });
            const history = yield* store.getRunHistory(teamId);
            expect(
              yield* store.appendAttemptHistory(teamId, {
                ...history.attempts[0]!,
                reason: "rewrite",
              }),
            ).toBe(false);
            expect(yield* store.getRunHistory(teamId, otherThread).pipe(Effect.flip)).toMatchObject(
              { reason: "not_found" },
            );
          }),
        );
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TeamStore.TeamStore;
            const history = yield* store.getRunHistory(teamId);
            expect(history.attempts).toMatchObject([
              {
                attemptSeq: 1,
                attempt: 1,
                status: "failed",
                reason: "Build failed",
                startedAt: createdAt,
                completedAt: first.completedAt,
                childThreadId: first.childThreadId,
                resolvedModel: first.resolvedModel,
              },
              {
                attemptSeq: 2,
                attempt: 2,
                status: "succeeded",
                childThreadId: "worker-two",
                reworkCount: 1,
              },
            ]);
            expect(history.events).toMatchObject([
              { seq: 1, kind: "run_started", at: createdAt },
              { seq: 2, kind: "node_rework_triggered", nodeId: "implement" },
            ]);
            const current = yield* store.getThreadState({ threadId: thread });
            expect(current.activeRun).not.toHaveProperty("attempts");
            expect(current.activeRun).not.toHaveProperty("events");
          }),
        );
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect("accepts and declines proposals atomically and replays their receipts", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const teamDbPath = path.join(config.stateDir, "team-runs", "team.sqlite");
      const updateDatabase = (sql: string) => {
        const db = new NodeSqlite.DatabaseSync(teamDbPath);
        try {
          db.exec(sql);
        } finally {
          db.close();
        }
      };

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          const accepting = makeProposal("accept");
          const declining = makeProposal("decline");
          const blocked = makeProposal("blocked");
          for (const proposal of [accepting, declining, blocked]) {
            yield* store.createProposal({ proposal, requestId: `proposal-${proposal.proposalId}` });
          }
          const snapshot = makeRun("accepted-run");
          const effect = { effectId: "launch", kind: "launch", payload: { node: "implement" } };
          const startInput = {
            snapshot,
            proposalId: accepting.proposalId,
            requestId: "accept-run",
            effects: [effect],
          } satisfies Parameters<TeamStore.TeamStore["Service"]["createRun"]>[0];
          const before = yield* store.getThreadState({ threadId: thread });
          const beforeEvents = yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 });

          // Fail the final event insert after the run, effect, and accepted proposal were written.
          yield* Effect.sync(() =>
            updateDatabase(
              "CREATE TRIGGER fail_accept BEFORE INSERT ON team_events WHEN NEW.request_id = 'accept-run' BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
            ),
          );
          yield* store.createRun(startInput).pipe(Effect.flip);
          assert.deepEqual(yield* store.getThreadState({ threadId: thread }), before);
          assert.deepEqual(
            yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }),
            beforeEvents,
          );
          assert.isNull(yield* store.readRunDetail({ threadId: thread, teamId: snapshot.teamId }));
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), []);
          yield* Effect.sync(() => updateDatabase("DROP TRIGGER fail_accept"));

          const start = yield* store.createRun(startInput);
          const accepted: TeamProposal = {
            ...accepting,
            status: "accepted",
            teamId: snapshot.teamId,
          };
          const acceptedState = yield* store.getThreadState({ threadId: thread });
          assert.equal(acceptedState.activeRun?.teamId, snapshot.teamId);
          assert.deepEqual(
            acceptedState.proposals.find(
              (proposal) => proposal.proposalId === accepting.proposalId,
            ),
            accepted,
          );
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [effect]);
          const events = yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 });
          assert.deepEqual(events.slice(-2), [
            { type: "proposal", parentThreadId: thread, seq: start.seq - 1, proposal: accepted },
            {
              type: "started",
              parentThreadId: thread,
              seq: start.seq,
              snapshot: { ...snapshot, seq: start.seq },
            },
          ]);
          assert.deepEqual(yield* store.createRun(startInput), start);

          const conflict = yield* store
            .createRun({
              snapshot: makeRun("blocked-run"),
              proposalId: blocked.proposalId,
              requestId: "blocked-start",
            })
            .pipe(Effect.flip);
          expect(conflict).toMatchObject({ _tag: "TeamStoreError", reason: "already_active" });
          assert.isNull(yield* store.readRunDetail({ threadId: thread, teamId: "blocked-run" }));
          assert.deepEqual(yield* store.getThreadState({ threadId: thread }), acceptedState);
          assert.deepEqual(
            yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }),
            events,
          );

          const closeInput = {
            threadId: thread,
            proposalId: declining.proposalId,
            status: "declined",
            requestId: "decline-proposal",
          } satisfies Parameters<TeamStore.TeamStore["Service"]["closeProposal"]>[0];
          const declined: TeamProposal = { ...declining, status: "declined" };
          yield* Effect.sync(() =>
            updateDatabase(
              "CREATE TRIGGER fail_decline BEFORE INSERT ON team_events WHEN NEW.request_id = 'decline-proposal' BEGIN SELECT RAISE(ABORT, 'injected failure'); END",
            ),
          );
          yield* store.closeProposal(closeInput).pipe(Effect.flip);
          assert.deepEqual(yield* store.getThreadState({ threadId: thread }), acceptedState);
          assert.deepEqual(
            yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }),
            events,
          );
          yield* Effect.sync(() => updateDatabase("DROP TRIGGER fail_decline"));

          assert.deepEqual(yield* store.closeProposal(closeInput), declined);
          assert.deepEqual(yield* store.closeProposal(closeInput), declined);
          const closedState = yield* store.getThreadState({ threadId: thread });
          assert.deepEqual(
            closedState.proposals.find((proposal) => proposal.proposalId === declining.proposalId),
            declined,
          );
          assert.deepEqual(
            closedState.proposals.find((proposal) => proposal.proposalId === blocked.proposalId),
            blocked,
          );
          const reused = yield* store
            .closeProposal({ ...closeInput, status: "cancelled" })
            .pipe(Effect.flip);
          expect(reused).toMatchObject({ _tag: "TeamStoreError", reason: "request_reused" });
          assert.deepEqual(yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }), [
            ...events,
            { type: "proposal", parentThreadId: thread, seq: start.seq + 1, proposal: declined },
          ]);
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("persists effects and deduplicates them after completion and restart", () =>
    Effect.gen(function* () {
      const snapshot = makeRun("run-effects");
      const dispatch = { effectId: "dispatch", kind: "launch", payload: { node: "implement" } };
      const notice = { effectId: "notice", kind: "notify", payload: { message: "started" } };
      const duplicate = { ...dispatch, payload: { node: "other" } };
      const ref = { threadId: thread, teamId: snapshot.teamId };

      const revision = yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          const start = yield* store.createRun({
            snapshot,
            requestId: "start",
            effects: [dispatch],
          });
          const running = yield* store.commit({
            ...ref,
            expectedRevision: start.revision,
            requestId: "running",
            changes: { status: "running" },
            effects: [duplicate, notice],
          });
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [dispatch, notice]);
          const before = yield* store.readRunDetail(ref);
          const events = yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 });
          const invalid = yield* store
            .commit({
              ...ref,
              expectedRevision: running.revision,
              requestId: "amend",
              changes: { status: "paused", ledger: { ...snapshot.ledger, reqVersion: 3 } },
              effects: [{ effectId: "rolled-back", kind: "notify", payload: {} }],
            })
            .pipe(Effect.flip);
          expect(invalid).toMatchObject({ _tag: "TeamStoreError", reason: "invalid_state" });
          assert.deepEqual(yield* store.readRunDetail(ref), before);
          assert.deepEqual(
            yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }),
            events,
          );
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [dispatch, notice]);

          const amended = yield* store.commit({
            ...ref,
            expectedRevision: running.revision,
            requestId: "amend",
            changes: { ledger: { ...snapshot.ledger, reqVersion: 2 } },
          });
          return amended.revision;
        }),
      );

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [dispatch, notice]);
          yield* store.completeEffect({ teamId: snapshot.teamId, effectId: dispatch.effectId });
          const command = {
            ...ref,
            expectedRevision: revision,
            requestId: "repeat-effects",
            changes: { status: "paused" },
            effects: [duplicate, { ...notice, payload: { message: "replacement" } }],
          } satisfies Parameters<TeamStore.TeamStore["Service"]["commit"]>[0];
          const result = yield* store.commit(command);
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [notice]);
          const events = yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 });
          assert.deepEqual(yield* store.commit(command), result);
          assert.deepEqual(
            yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }),
            events,
          );
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [notice]);
        }),
      );

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          assert.deepEqual(yield* store.listPendingEffects(snapshot.teamId), [notice]);
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("keeps revisions, requirement versions and event sequences independent", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const snapshot = makeRun("run-counters");
        const start = yield* store.createRun({ snapshot, requestId: "start" });
        const progress = yield* store.commit({
          threadId: thread,
          teamId: snapshot.teamId,
          expectedRevision: 1,
          requestId: "progress",
          changes: { nodeStates: { implement: { ...node, status: "running", attempt: 1 } } },
        });
        assert.equal(progress.revision, 1);
        assert.isAbove(progress.seq, start.seq);

        const command = {
          threadId: thread,
          teamId: snapshot.teamId,
          expectedRevision: 1,
          requestId: "run",
          changes: { status: "running" },
        } as const;
        const running = yield* store.commit(command);
        assert.equal(running.revision, 2);
        assert.isAbove(running.seq, progress.seq);
        const beforeConflict = yield* store.readRunDetail({
          threadId: thread,
          teamId: snapshot.teamId,
        });
        yield* store
          .commit({ ...command, requestId: "stale", changes: { status: "paused" } })
          .pipe(Effect.flip);
        assert.deepEqual(
          yield* store.readRunDetail({ threadId: thread, teamId: snapshot.teamId }),
          beforeConflict,
        );

        const ledger = {
          ...snapshot.ledger,
          reqVersion: 2,
          goal: "Ship the feature on web too",
          amendments: [
            { reqVersion: 2, summary: "Add web", updatedAt: "2026-11-02T00:00:00.000Z" },
          ],
        };
        const amended = yield* store.commit({
          threadId: thread,
          teamId: snapshot.teamId,
          expectedRevision: running.revision,
          requestId: "amend",
          changes: { ledger },
        });
        assert.equal(amended.revision, 3);
        assert.isAbove(amended.seq, running.seq);
        const afterAmendment = yield* store.readRunDetail({
          threadId: thread,
          teamId: snapshot.teamId,
        });
        expect(afterAmendment).toMatchObject({
          reqVersion: 2,
          revision: 3,
          seq: amended.seq,
          ledger,
        });

        // The saved receipt wins over a now-stale expectedRevision and has no side effects.
        assert.deepEqual(yield* store.commit(command), running);
        assert.deepEqual(
          yield* store.readRunDetail({ threadId: thread, teamId: snapshot.teamId }),
          afterAmendment,
        );
        const replanned = yield* store.commit({
          threadId: thread,
          teamId: snapshot.teamId,
          expectedRevision: amended.revision,
          requestId: "replan",
          changes: { dag: { phases: [] } },
        });
        assert.equal(replanned.revision, 4);
        assert.isAbove(replanned.seq, amended.seq);
        expect(
          yield* store.readRunDetail({ threadId: thread, teamId: snapshot.teamId }),
        ).toMatchObject({
          reqVersion: 2,
          revision: 4,
          seq: replanned.seq,
        });

        const events = yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 });
        assert.deepEqual(
          events.map((event) => event.seq),
          [start.seq, progress.seq, running.seq, amended.seq, replanned.seq],
        );
        assert.deepEqual(
          yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: running.seq, limit: 1 }),
          events.slice(3, 4),
        );
        assert.deepEqual(
          yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: replanned.seq }),
          [],
        );
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("admits only one concurrent edit for an expected revision", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const snapshot = makeRun("run-race");
        yield* store.createRun({ snapshot, requestId: "race-start" });
        const outcomes = yield* Effect.all(
          [
            store
              .commit({
                threadId: thread,
                teamId: snapshot.teamId,
                expectedRevision: 1,
                requestId: "edit-a",
                changes: { status: "running" },
              })
              .pipe(Effect.exit),
            store
              .commit({
                threadId: thread,
                teamId: snapshot.teamId,
                expectedRevision: 1,
                requestId: "edit-b",
                changes: { status: "paused" },
              })
              .pipe(Effect.exit),
          ],
          { concurrency: "unbounded" },
        );
        assert.equal(outcomes.filter(Exit.isSuccess).length, 1);
        assert.equal(outcomes.filter(Exit.isFailure).length, 1);
        const stored = yield* store.readRunDetail({ threadId: thread, teamId: snapshot.teamId });
        assert.equal(stored?.revision, 2);
        assert.equal(
          (yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 })).length,
          2,
        );
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect("coalesces concurrent retries of run and proposal creation", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const [firstStart, secondStart] = yield* Effect.all(
          [
            store.createRun({ snapshot: makeRun("race-run-a"), requestId: "same-start" }),
            store.createRun({ snapshot: makeRun("race-run-b"), requestId: "same-start" }),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(firstStart, secondStart);

        const [firstProposal, secondProposal] = yield* Effect.all(
          [
            store.createProposal({
              proposal: makeProposal("race-proposal-a"),
              clientRequestId: "same-proposal",
            }),
            store.createProposal({
              proposal: makeProposal("race-proposal-b"),
              clientRequestId: "same-proposal",
            }),
          ],
          { concurrency: "unbounded" },
        );
        assert.deepEqual(firstProposal, secondProposal);
        const state = yield* store.getThreadState({ threadId: thread });
        assert.equal(state.activeRun?.teamId, firstStart.teamId);
        assert.deepEqual(state.proposals, [firstProposal]);
        assert.lengthOf(yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 }), 2);
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "indexes proposals and archived runs by thread and supports event and history cursors",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          const proposal = makeProposal("proposal-a");
          const otherProposal = makeProposal("proposal-b", otherThread);
          yield* store.createProposal({ proposal, clientRequestId: "proposal-a-request" });
          yield* store.createProposal({
            proposal: otherProposal,
            clientRequestId: "proposal-b-request",
          });
          const first = makeRun("run-old", thread, "2026-11-01T00:00:00.000Z");
          const second = makeRun("run-new", thread, "2026-11-02T00:00:00.000Z");
          const active = makeRun("run-active", thread, "2026-11-03T00:00:00.000Z");
          const startFirst = yield* store.createRun({ snapshot: first, requestId: "start-old" });
          yield* store.commit({
            threadId: thread,
            teamId: first.teamId,
            expectedRevision: startFirst.revision,
            requestId: "finish-old",
            changes: { status: "completed", completedAt: "2026-11-01T12:00:00.000Z" },
          });
          const startSecond = yield* store.createRun({ snapshot: second, requestId: "start-new" });
          yield* store.commit({
            threadId: thread,
            teamId: second.teamId,
            expectedRevision: startSecond.revision,
            requestId: "finish-new",
            changes: { status: "cancelled", completedAt: "2026-11-02T12:00:00.000Z" },
          });
          const startActive = yield* store.createRun({
            snapshot: active,
            requestId: "start-active",
          });
          assert.isAbove(startActive.seq, startFirst.seq);

          const state = yield* store.getThreadState({ threadId: thread });
          assert.equal(state.activeRun?.teamId, active.teamId);
          assert.deepEqual(state.proposals, [proposal]);
          assert.sameMembers(
            state.archivedRuns.map((run) => run.teamId),
            [first.teamId, second.teamId],
          );
          const older = yield* store.getThreadState({
            threadId: thread,
            before: "2026-11-02T00:00:00.000Z",
          });
          assert.deepEqual(
            older.archivedRuns.map((run) => run.teamId),
            [first.teamId],
          );
          const limited = yield* store.getThreadState({ threadId: thread, limit: 1 });
          assert.lengthOf(limited.archivedRuns, 1);
          assert.deepEqual((yield* store.getThreadState({ threadId: otherThread })).proposals, [
            otherProposal,
          ]);

          const anchors = yield* store.listThreadAnchors();
          const own = anchors.find((anchor) => anchor.parentThreadId === thread);
          const other = anchors.find((anchor) => anchor.parentThreadId === otherThread);
          expect(own).toMatchObject({ activeTeamId: active.teamId, hasPendingProposal: true });
          expect(own?.proposalAnchors).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                proposalId: proposal.proposalId,
                afterTurnItemId: proposal.afterTurnItemId,
                anchorRunId: proposal.anchorRunId,
              }),
            ]),
          );
          expect(own?.summaryAnchors).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                teamId: first.teamId,
                status: "completed",
                afterTurnItemId: first.afterTurnItemId,
              }),
              expect.objectContaining({
                teamId: second.teamId,
                status: "cancelled",
                anchorRunId: second.anchorRunId,
              }),
            ]),
          );
          expect(other).toMatchObject({ activeTeamId: null, hasPendingProposal: true });

          const events = yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: 0 });
          assert.isAtLeast(events.length, 6);
          const otherEvents = yield* store.listEventsAfterSeq({
            threadId: otherThread,
            afterSeq: 0,
          });
          assert.lengthOf(otherEvents, 1);
          const firstEvent = events[0];
          const secondEvent = events[1];
          if (firstEvent === undefined || secondEvent === undefined)
            throw new Error("Expected at least two events");
          assert.equal(otherEvents[0]?.seq, firstEvent.seq);
          let previousSeq = 0;
          for (const event of events) {
            assert.isAbove(event.seq, previousSeq);
            previousSeq = event.seq;
          }
          assert.deepEqual(
            yield* store.listEventsAfterSeq({ threadId: thread, afterSeq: secondEvent.seq }),
            events.slice(2),
          );
          const firstRunEvents = yield* store.listEventsAfterSeq({
            threadId: thread,
            teamId: first.teamId,
            afterSeq: 0,
          });
          assert.isAbove(firstRunEvents.length, 0);
          for (const event of firstRunEvents) {
            if (event.type === "started") assert.equal(event.snapshot.teamId, first.teamId);
            if (event.type === "changed") assert.equal(event.teamId, first.teamId);
          }
          assert.isTrue(events.every((event) => event.parentThreadId === thread));
        }),
      ).pipe(Effect.provide(layerTest)),
  );
});
