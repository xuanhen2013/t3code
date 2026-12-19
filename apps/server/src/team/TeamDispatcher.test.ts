import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  ProjectId,
  ThreadId,
  type TaskLedger,
  type TeamNodeState,
  type TeamSnapshot,
  type TeamWorkerOutput,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as TeamDispatcher from "./TeamDispatcher.ts";
import * as TeamStore from "./TeamStore.ts";

const threadId = ThreadId.make("thread:team-dispatcher");
const teamId = "team-dispatcher";
const now = "2026-11-01T00:00:00.000Z";

const worker = (id: string, status: "running" | "succeeded"): TeamNodeState => ({
  status,
  childThreadId: ThreadId.make(`thread:${id}`),
  resolvedModel: null,
  basedOnReqVersion: 1,
  stale: false,
  attempt: 1,
  reworkCount: 0,
  startedAt: now,
  completedAt: status === "succeeded" ? now : null,
});

const initial: TeamSnapshot = {
  teamId,
  parentThreadId: threadId,
  projectId: ProjectId.make("project:team-dispatcher"),
  status: "running",
  reqVersion: 1,
  revision: 1,
  seq: 0,
  ledger: {
    reqVersion: 1,
    goal: "Ship the feature",
    constraints: { platform: "web" },
    contracts: { api: "JSON" },
    facts: { branch: "main" },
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
            id: "api",
            kind: "agent",
            title: "API",
            capability: "coder",
            task: "Build API",
            isolation: "worktree",
            dependsOn: [],
            reads: ["constraints.platform"],
          },
          {
            id: "ui",
            kind: "agent",
            title: "UI",
            capability: "coder",
            task: "Build UI",
            isolation: "worktree",
            dependsOn: [],
            reads: ["constraints.platform"],
          },
          {
            id: "client",
            kind: "agent",
            title: "Client",
            capability: "coder",
            task: "Build client",
            isolation: "worktree",
            dependsOn: ["api"],
            reads: ["contracts.api"],
          },
          {
            id: "docs",
            kind: "agent",
            title: "Docs",
            capability: "coder",
            task: "Write docs",
            isolation: "worktree",
            dependsOn: [],
            reads: ["facts.branch"],
          },
          { id: "checks", kind: "gate", title: "Checks", dependsOn: ["client"], gateId: "check" },
        ],
      },
    ],
  },
  nodeStates: {
    api: worker("api", "succeeded"),
    ui: worker("ui", "running"),
    client: worker("client", "running"),
    docs: worker("docs", "running"),
    checks: {
      status: "pending",
      childThreadId: null,
      resolvedModel: null,
      basedOnReqVersion: 1,
      stale: false,
      attempt: 0,
      reworkCount: 0,
      startedAt: null,
      completedAt: null,
    },
  },
  pendingWorkerRequests: [],
  pendingActions: [
    {
      actionId: "approve-check",
      digest: "digest",
      kind: "gate_command",
      nodeId: "checks",
      executable: "npm",
      args: ["test"],
      cwd: "integration",
    },
  ],
  integration: null,
  afterTurnItemId: null,
  anchorRunId: null,
  createdAt: now,
  completedAt: null,
};

const scripts = { check: "npm test" };
const amendedLedger: TaskLedger = {
  ...initial.ledger,
  reqVersion: 2,
  constraints: { platform: "desktop" },
  amendments: [{ reqVersion: 2, summary: "Target desktop", updatedAt: now }],
};
const output: TeamWorkerOutput = { status: "success", basedOnReqVersion: 1, summary: "Done" };
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-team-dispatcher-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const withStore = <A, E, R>(program: Effect.Effect<A, E, R | TeamStore.TeamStore>) =>
  program.pipe(Effect.provide(TeamStore.layer), Effect.scoped);

describe("team dispatch planning", () => {
  it.effect("commits V2 impact closure and steers together, rejecting a stale calculation", () =>
    Effect.gen(function* () {
      const config = yield* ServerConfig.ServerConfig;
      const path = yield* Path.Path;
      const databasePath = path.join(config.stateDir, "team-runs", "team.sqlite");
      const runSql = (sql: string) => {
        const database = new NodeSqlite.DatabaseSync(databasePath);
        try {
          database.exec(sql);
        } finally {
          database.close();
        }
      };
      const outcome = yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          yield* store.createRun({ snapshot: initial, requestId: "start" });
          const original = yield* store.readRunDetail({ threadId, teamId });
          if (original === null) throw new Error("Missing run");
          const staleAmendment = TeamDispatcher.amendRun(original, amendedLedger, scripts);

          const docsFinished = { ...worker("docs", "succeeded"), output };
          yield* store.commit({
            threadId,
            teamId,
            requestId: "docs-finished",
            expectedRevision: original.revision,
            expectedSeq: original.seq,
            changes: { nodeStates: { docs: docsFinished } },
          });
          const afterDocs = yield* store.readRunDetail({ threadId, teamId });
          if (afterDocs === null) throw new Error("Missing run after docs result");
          expect(afterDocs.revision).toBe(original.revision);
          expect(afterDocs.seq).toBeGreaterThan(original.seq);
          const rejected = yield* Effect.flip(
            store.commit({
              threadId,
              teamId,
              requestId: "stale-amendment",
              expectedRevision: original.revision,
              expectedSeq: original.seq,
              ...staleAmendment,
            }),
          );
          expect(rejected).toMatchObject({ _tag: "TeamStoreError", reason: "invalid_state" });
          expect(yield* store.readRunDetail({ threadId, teamId })).toEqual(afterDocs);
          expect(yield* store.listPendingEffects(teamId)).toEqual([]);
          expect(yield* store.listEventsAfterSeq({ threadId, teamId, afterSeq: 0 })).toHaveLength(
            2,
          );

          const amendment = TeamDispatcher.amendRun(afterDocs, amendedLedger, scripts);
          yield* Effect.sync(() =>
            runSql(`CREATE TRIGGER fail_steer BEFORE INSERT ON team_effects
              WHEN NEW.kind = 'steer' BEGIN SELECT RAISE(ABORT, 'steer write failed'); END`),
          );
          const failedCommit = yield* store
            .commit({
              threadId,
              teamId,
              requestId: "amend-rollback",
              expectedRevision: afterDocs.revision,
              expectedSeq: afterDocs.seq,
              ...amendment,
            })
            .pipe(Effect.exit);
          expect(failedCommit._tag).toBe("Failure");
          expect(yield* store.readRunDetail({ threadId, teamId })).toEqual(afterDocs);
          expect(yield* store.listPendingEffects(teamId)).toEqual([]);
          expect(yield* store.listEventsAfterSeq({ threadId, teamId, afterSeq: 0 })).toHaveLength(
            2,
          );
          yield* Effect.sync(() => runSql("DROP TRIGGER fail_steer"));

          const receipt = yield* store.commit({
            threadId,
            teamId,
            requestId: "amend-v2",
            expectedRevision: afterDocs.revision,
            expectedSeq: afterDocs.seq,
            ...amendment,
          });
          const result = yield* store.readRunDetail({ threadId, teamId });
          if (result === null) throw new Error("Missing amended run");
          expect(result.reqVersion).toBe(2);
          expect(result.ledger).toEqual(amendedLedger);
          expect(result.nodeStates.api).toMatchObject({
            status: "pending",
            stale: true,
            attempt: 1,
            basedOnReqVersion: 2,
          });
          expect(result.nodeStates.ui).toMatchObject({
            status: "running",
            stale: true,
            attempt: 1,
            basedOnReqVersion: 1,
          });
          expect(result.nodeStates.client).toMatchObject({
            status: "running",
            stale: true,
            attempt: 1,
            basedOnReqVersion: 1,
          });
          expect(result.nodeStates.checks).toMatchObject({
            status: "pending",
            basedOnReqVersion: 2,
          });
          expect(result.nodeStates.docs).toEqual(docsFinished);
          expect(result.pendingActions).toEqual([]);
          const effects = yield* store.listPendingEffects(teamId);
          expect(effects).toHaveLength(2);
          expect(effects).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                kind: "steer",
                payload: { nodeId: "ui", attempt: 1, threadId: ThreadId.make("thread:ui") },
              }),
              expect.objectContaining({
                kind: "steer",
                payload: { nodeId: "client", attempt: 1, threadId: ThreadId.make("thread:client") },
              }),
            ]),
          );
          const events = yield* store.listEventsAfterSeq({ threadId, teamId, afterSeq: 0 });
          expect(events).toHaveLength(3);
          expect(events[2]).toMatchObject({
            type: "changed",
            reqVersion: 2,
            changes: { ledger: amendedLedger, nodeStates: amendment.changes.nodeStates },
          });

          expect(
            yield* store.commit({
              threadId,
              teamId,
              requestId: "amend-v2",
              expectedRevision: afterDocs.revision,
              expectedSeq: afterDocs.seq,
              ...amendment,
            }),
          ).toEqual(receipt);
          return { result, effects };
        }),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TeamStore.TeamStore;
          expect(yield* store.readRunDetail({ threadId, teamId })).toEqual(outcome.result);
          expect(yield* store.listPendingEffects(teamId)).toEqual(outcome.effects);
          expect(yield* store.listEventsAfterSeq({ threadId, teamId, afterSeq: 0 })).toHaveLength(
            3,
          );
        }),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("freezes the failed gate and completed dependency before automatic rework", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* TeamStore.TeamStore;
        const checks = {
          ...initial.nodeStates.checks!,
          status: "running" as const,
          startedAt: now,
          attempt: 1,
          gate: { exitCode: 7, artifactId: "log", outputBytes: 6, tailPreview: "secret" },
        };
        const run = {
          ...initial,
          nodeStates: { ...initial.nodeStates, client: worker("client", "succeeded"), checks },
        };
        yield* store.createRun({ snapshot: run, requestId: "start" });
        const gate = run.dag.phases[0]!.nodes.find((node) => node.id === "checks");
        if (gate?.kind !== "gate") throw new Error("Missing gate");
        const changes = TeamDispatcher.rework(
          run,
          { ...gate, onFailure: { rework: ["client"], maxReworks: 1 } },
          { ...checks, status: "failed", completedAt: now },
        );
        yield* store.commit({
          threadId,
          teamId,
          changes,
          expectedRevision: 1,
          requestId: "rework",
        });
        expect((yield* store.readRunDetail({ teamId, threadId }))?.nodeStates).toMatchObject({
          client: { status: "pending", reworkCount: 1, startedAt: null },
          checks: { status: "pending", reworkCount: 1, startedAt: null },
        });
        const history = yield* store.getRunHistory(teamId);
        expect(history.attempts).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              nodeId: "client",
              status: "succeeded",
              startedAt: now,
              completedAt: now,
            }),
            expect.objectContaining({
              nodeId: "checks",
              status: "failed",
              reason: "exit 7",
              startedAt: now,
            }),
          ]),
        );
        expect(history.events.map((event) => event.kind)).toEqual([
          "run_started",
          "gate_finished",
          "node_rework_triggered",
          "node_rework_triggered",
        ]);
        expect(JSON.stringify(history)).not.toContain("secret");
      }),
    ).pipe(Effect.provide(layerTest)),
  );

  it("captures the previous child when a fallback replaces a running model in one transition", () => {
    const next = {
      ...worker("fallback", "running"),
      attempt: 2,
      startedAt: "2026-11-01T00:01:00.000Z",
    };
    expect(
      TeamDispatcher.completedAttempts(initial, { nodeStates: { ui: next } }, next.startedAt),
    ).toMatchObject([
      {
        nodeId: "ui",
        attempt: 1,
        status: "failed",
        childThreadId: initial.nodeStates.ui?.childThreadId,
        startedAt: now,
        completedAt: next.startedAt,
        reason: "model_fallback",
      },
    ]);
  });

  it("revalidates unaffected V1 results while rejecting changed, dependent, or unproven work", () => {
    const amendment = TeamDispatcher.amendRun(initial, amendedLedger, scripts);
    const nodeStates = Object.fromEntries(
      Object.entries({ ...initial.nodeStates, ...amendment.changes.nodeStates }).filter(
        (entry): entry is [string, TeamNodeState] => entry[1] !== null,
      ),
    );
    const updated: TeamSnapshot = { ...initial, ledger: amendedLedger, reqVersion: 2, nodeStates };
    const history = [{ reqVersion: 2, changedKeys: ["constraints.platform"] }];
    expect(TeamDispatcher.workerVersion(updated, "docs", output, history)).toBe("revalidated");
    expect(TeamDispatcher.workerVersion(updated, "ui", output, history)).toBe("stale");
    expect(TeamDispatcher.workerVersion(updated, "client", output, history)).toBe("stale");
    expect(TeamDispatcher.workerVersion(updated, "docs", output, [])).toBe("stale");
    expect(
      TeamDispatcher.workerVersion(updated, "client", { ...output, basedOnReqVersion: 2 }, history),
    ).toBe("current");
    expect(
      TeamDispatcher.workerVersion(updated, "docs", { ...output, basedOnReqVersion: 3 }, history),
    ).toBe("stale");
  });

  it("honors an explicit question or update and recognizes ordinary questions in auto mode", () => {
    expect(
      TeamDispatcher.changeIntent({
        type: "change",
        intent: "question",
        text: "Change the target to desktop",
      }),
    ).toBe("question");
    expect(
      TeamDispatcher.changeIntent({
        type: "change",
        intent: "update",
        text: "What is the status?",
      }),
    ).toBe("update");
    expect(
      TeamDispatcher.changeIntent({
        type: "change",
        intent: "auto",
        text: "What is the current status?",
      }),
    ).toBe("question");
    expect(
      TeamDispatcher.changeIntent({ type: "change", intent: "auto", text: "现在进度如何？" }),
    ).toBe("question");
    expect(
      TeamDispatcher.changeIntent({
        type: "change",
        intent: "auto",
        text: "Change the platform to desktop",
      }),
    ).toBe("update");
  });

  it("treats a polite request to change requirements as an update in auto mode", () => {
    expect(
      TeamDispatcher.changeIntent({
        type: "change",
        intent: "auto",
        text: "Can you update the platform to desktop?",
      }),
    ).toBe("update");
  });
});
