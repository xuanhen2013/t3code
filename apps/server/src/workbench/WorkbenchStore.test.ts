import * as NodeSqlite from "node:sqlite";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { EnvironmentId, ProjectId, ThreadId, type Attempt, type Wave } from "@t3tools/contracts";
import { applySpecPatch } from "@t3tools/shared/workbench";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { reduceProbe } from "./ProbeReducer.ts";
import { finishAttempt } from "./WorkbenchEngine.ts";
import * as WorkbenchStore from "./WorkbenchStore.ts";

const threadId = ThreadId.make("thread:workbench-store");
const projectId = ProjectId.make("project:workbench-store");
const resource = { threadId, projectId };
const layerTest = ServerConfig.layerTest(process.cwd(), { prefix: "t3-workbench-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);
const withStore = <A, E, R>(program: Effect.Effect<A, E, R | WorkbenchStore.WorkbenchStore>) =>
  program.pipe(Effect.provide(WorkbenchStore.layer), Effect.scoped);

describe("WorkbenchStore", () => {
  it.effect("does not let an older generation keep a grant or commit a late result", () =>
    withStore(
      Effect.gen(function* () {
        const store = yield* WorkbenchStore.WorkbenchStore;
        const oldChild = ThreadId.make("thread:old-generation");
        const newChild = ThreadId.make("thread:new-generation");
        const waveId = "wave:generation";
        const frozen = {
          specRevision: 0,
          blockVersions: {},
          sourceRefs: [],
          artifactIds: [],
          reads: [],
          target: { kind: "spec" as const },
        };
        yield* store.transact(resource, (state) => {
          const wave: Wave = {
            id: waveId,
            specId: state.spec.id,
            parentThreadId: threadId,
            kind: "probe",
            intent: "Inspect",
            input: frozen,
            status: "running",
            waitReasons: [],
            publishOutcome: "none",
            revision: 1,
            round: 1,
            budget: { maxAttempts: 3, maxRounds: 1, timeoutMs: 1000 },
            createdAt: state.at,
            updatedAt: state.at,
          };
          const attempt = (generation: number, childThreadId: ThreadId): Attempt => ({
            id: `attempt:${generation}`,
            waveId,
            slotId: "slot-1",
            generation,
            round: 1,
            childThreadId,
            input: frozen,
            status: "running",
            readOnly: "no_tools",
          });
          return {
            wave,
            attempts: [attempt(1, oldChild), attempt(2, newChild)],
            context: {
              cwd: "/home/user",
              packet: "Frozen",
              human: true,
              skills: [],
              grant: {
                runtimeMode: "approval-required",
                interactionMode: "default",
                tools: ["t3_spec_read"],
              },
            },
          };
        });
        const before = yield* store.get(threadId);
        const ignored = yield* store.transact({ ...resource, waveId }, (state) =>
          finishAttempt(
            EnvironmentId.make("environment:workbench"),
            state,
            { threadId, waveId, attemptId: "attempt:1", generation: 1, kind: "dispatch" },
            {
              kind: "evidence",
              value: {
                evidence: [{ claim: "Old", source: { kind: "artifact", artifactId: "a" } }],
              },
            },
          ),
        );
        expect(ignored).toBeNull();
        expect(yield* store.get(threadId)).toEqual(before);
        expect(yield* store.grant(oldChild)).toBeNull();
        expect(yield* store.grant(newChild)).toMatchObject({ wave: { id: waveId } });
      }),
    ).pipe(Effect.provide(layerTest)),
  );
  it.effect(
    "keeps ordinary reads lazy, then atomically preserves edits and receipts across reopen",
    () =>
      Effect.gen(function* () {
        const config = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const filename = path.join(config.stateDir, "workbench", "workbench.sqlite");
        const request = {
          threadId,
          requestId: "create-goal",
          requestDigest: WorkbenchStore.canonicalDigest({ goal: "Initial", kind: "goal" }),
        };

        yield* withStore(
          Effect.gen(function* () {
            const store = yield* WorkbenchStore.WorkbenchStore;
            expect((yield* store.get(threadId)).spec).toBeNull();
            expect(yield* store.receipt(request)).toBeNull();
            expect(yield* store.effects()).toEqual([]);
            expect(yield* Stream.runHead(store.subscribe(threadId))).toMatchObject({
              _tag: "Some",
              value: { type: "snapshot", state: { spec: null, seq: 0 } },
            });
            expect(yield* fs.exists(filename)).toBe(false);

            const first = yield* store.transact({ ...resource, request }, (state) => ({
              edits: [
                applySpecPatch(
                  state.spec,
                  {
                    blockId: "goal",
                    expectedBlockVersion: 0,
                    value: { kind: "goal", content: "Initial" },
                  },
                  "human",
                  state.at,
                  state.id,
                ),
              ],
            }));
            expect(first).toMatchObject({ seq: 1, specRevision: 1, block: { content: "Initial" } });
            const replay = yield* store.transact({ ...resource, request }, () => {
              throw new Error("An idempotent replay must not reduce again");
            });
            expect(replay).toEqual(first);
            const mismatch = yield* store
              .transact(
                {
                  ...resource,
                  request: {
                    ...request,
                    requestDigest: WorkbenchStore.canonicalDigest({ goal: "Different" }),
                  },
                },
                () => {
                  throw new Error("A reused request must not reduce");
                },
              )
              .pipe(Effect.flip);
            expect(mismatch).toMatchObject({ code: "request_reused" });
            expect((yield* store.get(threadId)).seq).toBe(1);
          }),
        );
        expect(yield* fs.exists(filename)).toBe(true);
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* WorkbenchStore.WorkbenchStore;
            expect(yield* store.receipt(request)).toMatchObject({ seq: 1, specRevision: 1 });
            expect(yield* store.get(threadId)).toMatchObject({
              seq: 1,
              spec: {
                specRevision: 1,
                blocks: [{ blockId: "goal", content: "Initial", lockedByHuman: true }],
              },
            });
          }),
        );
        const db = new NodeSqlite.DatabaseSync(filename, { readOnly: true });
        try {
          expect(db.prepare("PRAGMA user_version").get()?.["user_version"]).toBe(1);
        } finally {
          db.close();
        }
      }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "serializes a human edit and three independent probes without losing evidence or conflicts",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* WorkbenchStore.WorkbenchStore;
          yield* store.transact(resource, (state) => ({
            edits: [
              applySpecPatch(
                state.spec,
                {
                  blockId: "goal",
                  expectedBlockVersion: 0,
                  value: { kind: "goal", content: "Original" },
                },
                "human",
                state.at,
                state.id,
              ),
            ],
          }));
          const original = (yield* store.get(threadId)).spec?.blocks[0];
          const human = store.transact(
            { ...resource, block: { blockId: "goal", expectedBlockVersion: 1 } },
            (state) => ({
              edits: [
                applySpecPatch(
                  state.spec,
                  {
                    blockId: "goal",
                    expectedBlockVersion: 1,
                    value: { kind: "goal", content: "Human" },
                  },
                  "human",
                  state.at,
                  state.id,
                  state.base,
                ),
              ],
            }),
          );
          const probes = ["a", "b", "c"].map((id) =>
            store.transact(resource, (state) => ({
              edits: reduceProbe(
                state.spec,
                {
                  evidence: [
                    {
                      claim: `Finding ${id}`,
                      source: { kind: "artifact", artifactId: `artifact-${id}` },
                    },
                  ],
                },
                `attempt-${id}`,
                state.at,
              ).edits,
            })),
          );
          yield* Effect.all([human, ...probes], { concurrency: "unbounded" });
          const saved = yield* store.get(threadId);
          expect(saved.seq).toBe(5);
          expect(saved.spec?.specRevision).toBe(2);
          expect(saved.spec?.blocks.find((block) => block.blockId === "goal")).toMatchObject({
            content: "Human",
            blockVersion: 2,
            lockedByHuman: true,
          });
          expect(
            saved.spec?.blocks
              .flatMap((block) => (block.kind === "evidence" ? [block.content.claim] : []))
              .toSorted(),
          ).toEqual(["Finding a", "Finding b", "Finding c"]);

          const patch = {
            blockId: "goal",
            expectedBlockVersion: 1,
            value: { kind: "goal" as const, content: "Agent" },
          };
          const conflict = yield* store
            .transact(
              { ...resource, block: { blockId: "goal", expectedBlockVersion: 1 } },
              (state) => ({
                edits: [applySpecPatch(state.spec, patch, "agent", state.at, state.id, state.base)],
              }),
            )
            .pipe(Effect.flip);
          expect(conflict).toMatchObject({
            code: "revision_conflict",
            conflict: {
              base: original,
              current: { content: "Human", blockVersion: 2 },
              proposed: patch,
            },
          });
          const proposal = yield* store.transact(resource, (state) => ({
            edits: [
              applySpecPatch(
                state.spec,
                { ...patch, expectedBlockVersion: 2 },
                "agent",
                state.at,
                state.id,
              ),
            ],
          }));
          expect(proposal?.proposal).toMatchObject({ blockId: "goal", status: "pending" });
          const after = yield* store.get(threadId);
          expect(after.spec).toEqual(saved.spec);
          expect(after.proposals).toHaveLength(1);
        }),
      ).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "accepts independent waves on one thread and persists their out-of-order completions",
    () =>
      withStore(
        Effect.gen(function* () {
          const store = yield* WorkbenchStore.WorkbenchStore;
          const frozen = {
            specRevision: 0,
            blockVersions: {},
            sourceRefs: [],
            artifactIds: [],
            reads: [],
            target: { kind: "spec" as const },
          };
          const start = (id: string) =>
            store.transact(resource, (state) => {
              const wave: Wave = {
                id,
                specId: state.spec.id,
                parentThreadId: threadId,
                kind: "probe",
                intent: "Investigate",
                input: frozen,
                status: "running",
                waitReasons: [],
                publishOutcome: "none",
                revision: 1,
                round: 1,
                budget: { maxAttempts: 2, maxRounds: 1, timeoutMs: 1000 },
                createdAt: state.at,
                updatedAt: state.at,
              };
              const attempt: Attempt = {
                id: `attempt-${id}`,
                waveId: id,
                slotId: "slot",
                generation: 1,
                round: 1,
                input: frozen,
                status: "running",
                readOnly: "no_tools",
              };
              return {
                wave,
                attempts: [attempt],
                context: {
                  cwd: "/home/user",
                  packet: "Frozen material",
                  skills: [],
                  human: true,
                  grant: {
                    runtimeMode: "approval-required",
                    interactionMode: "default",
                    tools: ["t3_submit_output"],
                  },
                },
              };
            });
          yield* Effect.all([start("wave-a"), start("wave-b")], { concurrency: "unbounded" });
          const finish = (waveId: string) =>
            store.transact({ ...resource, waveId }, (state) => {
              if (!state.wave || !state.attempts[0]) throw new Error("Missing wave or attempt");
              return {
                wave: { ...state.wave, status: "succeeded", revision: state.wave.revision + 1 },
                attempts: [{ ...state.attempts[0], status: "succeeded" }],
              };
            });
          yield* finish("wave-b");
          const midway = yield* store.get(threadId);
          expect(midway.waves.map(({ id, status }) => [id, status])).toEqual([
            ["wave-a", "running"],
            ["wave-b", "succeeded"],
          ]);
          yield* finish("wave-a");
          const saved = yield* store.get(threadId);
          expect(saved.waves.map(({ id, status }) => [id, status])).toEqual([
            ["wave-a", "succeeded"],
            ["wave-b", "succeeded"],
          ]);
          expect(saved.attempts.map(({ id, status }) => [id, status])).toEqual([
            ["attempt-wave-a", "succeeded"],
            ["attempt-wave-b", "succeeded"],
          ]);
        }),
      ).pipe(Effect.provide(layerTest)),
  );
});
