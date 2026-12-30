import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as TaskLoopStore from "./TaskLoopStore.ts";

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-task-loop-store-" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

function run(id: string, overrides: Partial<TaskLoopRun> = {}): TaskLoopRun {
  return {
    id,
    revision: 1,
    projectId: ProjectId.make("project-1"),
    sourceThreadId: ThreadId.make(`source-${id}`),
    throughMessageId: null,
    executionThreadId: ThreadId.make(`execution-${id}`),
    commandId: null,
    messageId: null,
    phase: "awaiting_card",
    statusReason: { code: "card_ready" },
    badge: { color: "amber", needsAttention: true, round: 1, maxRounds: 3 },
    config: {
      developerPresetId: null,
      reviewerPresetId: null,
      reviewMode: "auto",
      deliveryTarget: "local_commit",
      useWorktree: false,
    },
    developerSelection: null,
    reviewerSelection: null,
    runtimeMode: "full-access",
    card: null,
    questions: [],
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    ...overrides,
  };
}

const withStore = <A, E, R>(effect: Effect.Effect<A, E, R | TaskLoopStore.TaskLoopStore>) =>
  effect.pipe(Effect.provide(Layer.fresh(TaskLoopStore.layer)));

describe("TaskLoopStore", () => {
  it.effect("does not create storage on read", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { baseDir } = yield* ServerConfig.ServerConfig;
      const before = (yield* fs.readDirectory(baseDir, { recursive: true })).sort();
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TaskLoopStore.TaskLoopStore;
          expect(yield* store.get("missing")).toBeNull();
          expect(yield* store.list({})).toEqual({ runs: [], projectRecipes: [] });
          expect(yield* store.getByThread({ threadId: ThreadId.make("missing") })).toBeNull();
          expect(store.isProtected(ThreadId.make("missing"))).toBe(false);
        }),
      );
      expect((yield* fs.readDirectory(baseDir, { recursive: true })).sort()).toEqual(before);
    }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("serializes competing revisions and rejects stale updates", () =>
    Effect.gen(function* () {
      const store = yield* TaskLoopStore.TaskLoopStore;
      const initial = run("cas");
      expect(yield* store.save(initial, 0)).toEqual(initial);
      const attempts = [
        { ...initial, revision: 2, statusReason: { code: "card_ready" as const } },
        { ...initial, revision: 2, statusReason: { code: "user_paused" as const } },
      ];
      const results = yield* Effect.forEach(
        attempts,
        (candidate) =>
          store.save(candidate, 1).pipe(
            Effect.map((value) => ({ ok: true as const, value })),
            Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
          ),
        { concurrency: "unbounded" },
      );
      const saved = results.filter((result) => result.ok);
      const rejected = results.filter((result) => !result.ok);
      expect(saved).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]?.error).toMatchObject({
        _tag: "TaskLoopError",
        code: "revision_conflict",
      });
      expect(yield* store.get(initial.id)).toEqual(saved[0]?.value);
      expect(yield* Effect.flip(store.save(initial, 0))).toMatchObject({
        _tag: "TaskLoopError",
        code: "revision_conflict",
      });
    }).pipe(withStore, Effect.provide(layerConfig)),
  );

  it.effect("persists running review threads, independent completion and a skipped author", () =>
    Effect.gen(function* () {
      const first = { instanceId: ProviderInstanceId.make("reviewer-a"), model: "model-a" };
      const second = { instanceId: ProviderInstanceId.make("reviewer-b"), model: "model-b" };
      const author = { instanceId: ProviderInstanceId.make("author"), model: "author-model" };
      const panel = [
        {
          selection: first,
          stage: "review",
          status: "running",
          threadId: ThreadId.make("review-a"),
        },
        {
          selection: second,
          stage: "review",
          status: "running",
          threadId: ThreadId.make("review-b"),
        },
        { selection: author, stage: "review", status: "skipped", skipReason: "same_as_developer" },
      ] as const;
      const initial: TaskLoopRun = {
        ...run("panel-progress", { phase: "reviewing", statusReason: { code: "reviewing" } }),
        reviewPanel: panel,
      };

      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TaskLoopStore.TaskLoopStore;
          yield* store.save(initial, 0);
        }),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TaskLoopStore.TaskLoopStore;
          const restored = (yield* store.get(initial.id))!;
          expect(restored.reviewPanel).toEqual(panel);
          const next: TaskLoopRun = {
            ...restored,
            revision: restored.revision + 1,
            reviewPanel: [{ ...panel[0], status: "succeeded" }, panel[1], panel[2]],
          };
          yield* store.save(next, restored.revision);
        }),
      );
      const restored = yield* withStore(
        Effect.flatMap(TaskLoopStore.TaskLoopStore, (store) => store.get(initial.id)),
      );
      expect(restored?.reviewPanel).toEqual([
        { ...panel[0], status: "succeeded" },
        panel[1],
        panel[2],
      ]);
    }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("locks the canonical workspace and releases it when development stops", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-loop-workspace-" });
      const workspace = path.join(root, "worktree");
      const alias = path.join(root, "alias");
      yield* fs.makeDirectory(workspace);
      yield* fs.symlink(workspace, alias);
      const store = yield* TaskLoopStore.TaskLoopStore;
      const first = yield* store.save(run("first"), 0);
      const second = yield* store.save(run("second"), 0);
      const activeFirst = yield* store.save(
        { ...first, revision: 2, phase: "developing", statusReason: { code: "running" } },
        1,
        { workspace },
      );
      expect(
        yield* Effect.flip(
          store.save(
            { ...second, revision: 2, phase: "developing", statusReason: { code: "running" } },
            1,
            { workspace: alias },
          ),
        ),
      ).toMatchObject({ _tag: "TaskLoopError", code: "workspace_busy" });
      expect(yield* store.get(second.id)).toEqual(second);
      const pausedFirst = yield* store.save(
        { ...activeFirst, revision: 3, phase: "paused", statusReason: { code: "user_paused" } },
        2,
      );
      const activeSecond = yield* store.save(
        { ...second, revision: 2, phase: "developing", statusReason: { code: "running" } },
        1,
        { workspace: alias },
      );
      expect(activeSecond.phase).toBe("developing");
      expect(
        yield* Effect.flip(
          store.save(
            { ...activeFirst, revision: 4, phase: "developing", statusReason: { code: "running" } },
            3,
            { workspace },
          ),
        ),
      ).toMatchObject({ _tag: "TaskLoopError", code: "workspace_busy" });
      const pausedSecond = yield* store.save(
        { ...activeSecond, revision: 3, phase: "paused", statusReason: { code: "user_paused" } },
        2,
      );
      const claims = yield* Effect.forEach(
        [
          { run: pausedFirst, workspace },
          { run: pausedSecond, workspace: alias },
        ],
        (claim) =>
          store
            .save(
              {
                ...claim.run,
                revision: 4,
                phase: "developing",
                statusReason: { code: "running" },
              },
              3,
              { workspace: claim.workspace },
            )
            .pipe(
              Effect.map((value) => ({ ok: true as const, value })),
              Effect.catch((error) => Effect.succeed({ ok: false as const, error })),
            ),
        { concurrency: "unbounded" },
      );
      expect(claims.filter((claim) => claim.ok)).toHaveLength(1);
      const failedClaim = claims.find((claim) => !claim.ok);
      expect(failedClaim?.error).toMatchObject({ _tag: "TaskLoopError", code: "workspace_busy" });
    }).pipe(withStore, Effect.provide(layerConfig)),
  );

  it.effect(
    "persists runs, remembered project recipes, and workspace ownership across restart",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const workspace = yield* fs.makeTempDirectoryScoped({ prefix: "t3-task-loop-restart-" });
        const initial = run("restart", {
          phase: "developing",
          statusReason: { code: "running" },
          config: { ...run("restart").config, reviewMode: "manual", useWorktree: true },
        });
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TaskLoopStore.TaskLoopStore;
            yield* store.save(initial, 0, { workspace, rememberRecipe: true });
          }),
        );
        yield* withStore(
          Effect.gen(function* () {
            const store = yield* TaskLoopStore.TaskLoopStore;
            expect(yield* store.get(initial.id)).toEqual(initial);
            expect(yield* store.getByThread({ threadId: initial.sourceThreadId })).toEqual(initial);
            expect(yield* store.getByThread({ threadId: initial.executionThreadId! })).toEqual(
              initial,
            );
            const snapshot = yield* store.list({ projectId: initial.projectId });
            expect(snapshot.runs).toContainEqual(initial);
            expect(snapshot.projectRecipes).toContainEqual({
              projectId: initial.projectId,
              config: initial.config,
              updatedAt: initial.updatedAt,
            });
            expect(store.isProtected(initial.sourceThreadId)).toBe(true);
            expect(store.isProtected(initial.executionThreadId!)).toBe(true);
            expect(yield* store.list({ projectId: ProjectId.make("another-project") })).toEqual({
              runs: [],
              projectRecipes: [],
            });
            const another = run("after-restart");
            yield* store.save(another, 0);
            expect(
              yield* Effect.flip(
                store.save(
                  {
                    ...another,
                    revision: 2,
                    phase: "developing",
                    statusReason: { code: "running" },
                  },
                  1,
                  { workspace },
                ),
              ),
            ).toMatchObject({ _tag: "TaskLoopError", code: "workspace_busy" });
          }),
        );
      }).pipe(Effect.provide(layerConfig)),
  );

  it.effect("keeps a shared source or execution thread protected until all its runs finish", () =>
    Effect.gen(function* () {
      const first = run("owner");
      const second = run("dependent", { sourceThreadId: first.executionThreadId! });
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TaskLoopStore.TaskLoopStore;
          yield* store.save(first, 0);
          yield* store.save(second, 0);
          expect(store.isProtected(second.sourceThreadId)).toBe(true);
        }),
      );
      yield* withStore(
        Effect.gen(function* () {
          const store = yield* TaskLoopStore.TaskLoopStore;
          expect(store.isProtected(second.sourceThreadId)).toBe(true);
          yield* store.save(
            {
              ...first,
              revision: 2,
              phase: "completed",
              statusReason: { code: "development_completed" },
            },
            1,
          );
          expect(store.isProtected(first.sourceThreadId)).toBe(false);
          expect(store.isProtected(second.sourceThreadId)).toBe(true);
          expect(store.isProtected(second.executionThreadId!)).toBe(true);
          yield* store.save(
            {
              ...second,
              revision: 2,
              phase: "completed",
              statusReason: { code: "development_completed" },
            },
            1,
          );
          expect(store.isProtected(second.sourceThreadId)).toBe(false);
          expect(store.isProtected(second.executionThreadId!)).toBe(false);
        }),
      );
    }).pipe(Effect.provide(layerConfig)),
  );
});
