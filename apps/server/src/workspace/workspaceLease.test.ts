import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as Quiescence from "@t3tools/shared/Quiescence";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  withCheckpointRestoreReservation,
  withTurnStartReservation,
  withWorkspaceWriteReservation,
} from "./workspaceLease.ts";

it.effect(
  "reserves overlapping real workspaces across publication, turn starts and checkpoints",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-reserve-" }));
      const checkout = path.join(root, "checkout");
      const child = path.join(checkout, "nested");
      const other = path.join(root, "other");
      const alias = path.join(root, "alias");
      yield* fs.makeDirectory(child, { recursive: true });
      yield* fs.makeDirectory(other);
      yield* fs.symlink(checkout, alias);

      const holding = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const writer = yield* withWorkspaceWriteReservation(
        fs,
        path,
        checkout,
        Deferred.succeed(holding, undefined).pipe(Effect.andThen(Deferred.await(release))),
      ).pipe(Effect.forkChild({ startImmediately: true }));
      yield* Deferred.await(holding);

      const blockedRoot = yield* Deferred.make<void>();
      const blockedNested = yield* Deferred.make<void>();
      const blockedRestore = yield* Deferred.make<void>();
      const completed: string[] = [];
      const record = (name: string) => Effect.sync(() => void completed.push(name));
      const observeWait = (signal: Deferred.Deferred<void>): Quiescence.QuiescenceTracker => ({
        busy: (effect) => effect,
        waiting: (effect) => Deferred.succeed(signal, undefined).pipe(Effect.andThen(effect)),
        enqueue: () => () => {},
      });
      const rootTurn = yield* withTurnStartReservation(fs, path, alias, record("root-turn")).pipe(
        Effect.provideService(Quiescence.Quiescence, observeWait(blockedRoot)),
        Effect.forkChild({ startImmediately: true }),
      );
      // A missing worktree below a symlink is canonicalized through its existing ancestor.
      const nestedTurn = yield* withTurnStartReservation(
        fs,
        path,
        path.join(alias, "nested", "missing-worktree"),
        record("nested-turn"),
      ).pipe(
        Effect.provideService(Quiescence.Quiescence, observeWait(blockedNested)),
        Effect.forkChild({ startImmediately: true }),
      );
      const checkpoint = yield* withCheckpointRestoreReservation(
        fs,
        path,
        child,
        record("checkpoint"),
      ).pipe(
        Effect.provideService(Quiescence.Quiescence, observeWait(blockedRestore)),
        Effect.forkChild({ startImmediately: true }),
      );
      yield* Effect.all([
        Deferred.await(blockedRoot),
        Deferred.await(blockedNested),
        Deferred.await(blockedRestore),
      ]);
      yield* withTurnStartReservation(fs, path, other, record("other-turn"));
      expect(completed).toEqual(["other-turn"]);

      yield* Fiber.interrupt(nestedTurn);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(writer);
      yield* Fiber.join(rootTurn);
      yield* Fiber.join(checkpoint);
      expect(completed.toSorted()).toEqual(["checkpoint", "other-turn", "root-turn"]);
      yield* withWorkspaceWriteReservation(fs, path, child, record("after-interrupt"));
      expect(completed).toContain("after-interrupt");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("waits for an already-starting turn or checkpoint before a workspace write", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-reserve-" }));
    const child = path.join(root, "worktree");
    yield* fs.makeDirectory(child);
    const runScenario = (kind: "turn" | "checkpoint") =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const blocked = yield* Deferred.make<void>();
        const holderEffect = Deferred.succeed(entered, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const holder = yield* (
          kind === "turn"
            ? withTurnStartReservation(fs, path, child, holderEffect)
            : withCheckpointRestoreReservation(fs, path, child, holderEffect)
        ).pipe(Effect.forkChild({ startImmediately: true }));
        yield* Deferred.await(entered);
        let wrote = false;
        const tracker: Quiescence.QuiescenceTracker = {
          busy: (effect) => effect,
          waiting: (effect) => Deferred.succeed(blocked, undefined).pipe(Effect.andThen(effect)),
          enqueue: () => () => {},
        };
        const writer = yield* withWorkspaceWriteReservation(
          fs,
          path,
          root,
          Effect.sync(() => {
            wrote = true;
          }),
        ).pipe(
          Effect.provideService(Quiescence.Quiescence, tracker),
          Effect.forkChild({ startImmediately: true }),
        );
        yield* Deferred.await(blocked);
        expect(wrote).toBe(false);
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(holder);
        yield* Fiber.join(writer);
        expect(wrote).toBe(true);
      });
    yield* runScenario("turn");
    yield* runScenario("checkpoint");
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
