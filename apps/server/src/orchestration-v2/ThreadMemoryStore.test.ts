import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ThreadMemoryStore from "./ThreadMemoryStore.ts";

const root = ThreadId.make("thread:memory-root");
const sourceThreadId = ThreadId.make("thread:memory-child");
const author = { author: "Astra", sourceThreadId };
const configLayer = () => ServerConfig.layerTest(process.cwd(), { prefix: "t3-memory-test-" });
const storeLayer = () => ThreadMemoryStore.layer.pipe(Layer.provideMerge(configLayer()));

it.layer(NodeServices.layer)("ThreadMemoryStore", (it) => {
  it.effect("keeps every concurrent append and attributes it to its source", () =>
    Effect.gen(function* () {
      const store = yield* ThreadMemoryStore.ThreadMemoryStore;
      const results = yield* Effect.all(
        Array.from({ length: 32 }, (_, i) =>
          store.update(
            root,
            { kind: "append", requestId: `append-${i}`, text: `note ${i}` },
            author,
          ),
        ),
        { concurrency: "unbounded" },
      );
      expect(results.every((result) => result.status === "ok")).toBe(true);

      const snapshot = yield* store.get(root);
      expect(snapshot.revision).toBe(32);
      expect(snapshot.blocks.map((block) => block.text).sort()).toEqual(
        Array.from({ length: 32 }, (_, i) => `note ${i}`).sort(),
      );
      expect(new Set(snapshot.blocks.map((block) => block.id)).size).toBe(32);
      expect(snapshot.blocks.every((block) => block.author === author.author)).toBe(true);
      expect(snapshot.blocks.every((block) => block.sourceThreadId === sourceThreadId)).toBe(true);
    }).pipe(Effect.provide(storeLayer())),
  );

  it.effect("deduplicates simultaneous and later retries within each thread family", () =>
    Effect.gen(function* () {
      const store = yield* ThreadMemoryStore.ThreadMemoryStore;
      const append = { kind: "append", requestId: "same-request", text: "only once" } as const;
      const retries = yield* Effect.all(
        Array.from({ length: 16 }, () => store.update(root, append, author)),
        { concurrency: "unbounded" },
      );
      expect(retries.every((result) => result.status === "ok")).toBe(true);
      yield* store.update(root, { kind: "append", requestId: "next", text: "later" }, author);
      yield* store.update(root, append, author);
      const snapshot = yield* store.get(root);
      expect(snapshot.revision).toBe(2);
      expect(snapshot.blocks.map((block) => block.text)).toEqual(["only once", "later"]);

      const mismatched = yield* Effect.result(
        store.update(root, { ...append, text: "different payload" }, author),
      );
      expect(mismatched._tag).toBe("Failure");
      expect((yield* store.get(root)).revision).toBe(2);

      const otherRoot = ThreadId.make("thread:other-root");
      yield* store.update(otherRoot, append, author);
      expect((yield* store.get(otherRoot)).blocks.map((block) => block.text)).toEqual([
        "only once",
      ]);
      expect((yield* store.get(root)).blocks.map((block) => block.text)).toEqual([
        "only once",
        "later",
      ]);
    }).pipe(Effect.provide(storeLayer())),
  );

  it.effect(
    "returns the latest snapshot for stale edits and restores the preceding blocks on undo",
    () =>
      Effect.gen(function* () {
        const store = yield* ThreadMemoryStore.ThreadMemoryStore;
        yield* store.update(root, { kind: "append", requestId: "first", text: "one" }, author);
        const second = yield* store.update(
          root,
          { kind: "append", requestId: "second", text: "two" },
          author,
        );
        const original = second.snapshot.blocks;

        for (const change of [
          { kind: "replace", expectedRevision: 1, requestId: "stale-replace", text: "lost" },
          { kind: "clear", expectedRevision: 1, requestId: "stale-clear" },
          { kind: "undo", expectedRevision: 1, requestId: "stale-undo" },
        ] as const) {
          const conflict = yield* store.update(root, change, author);
          expect(conflict.status).toBe("revision_conflict");
          expect(conflict.snapshot.revision).toBe(2);
          expect(conflict.snapshot.blocks).toEqual(original);
        }

        const replaced = yield* store.update(
          root,
          { kind: "replace", expectedRevision: 2, requestId: "replace", text: "replacement" },
          author,
        );
        expect(replaced.status).toBe("ok");
        expect(replaced.snapshot.revision).toBe(3);
        expect(replaced.snapshot.blocks.map((block) => block.text)).toEqual(["replacement"]);

        const undo = { kind: "undo", expectedRevision: 3, requestId: "undo-replace" } as const;
        const restored = yield* store.update(root, undo, author);
        expect(restored.status).toBe("ok");
        expect(restored.snapshot.revision).toBe(4);
        expect(restored.snapshot.blocks).toEqual(original);

        const cleared = yield* store.update(
          root,
          { kind: "clear", expectedRevision: 4, requestId: "clear" },
          author,
        );
        expect(cleared.snapshot.revision).toBe(5);
        expect(cleared.snapshot.blocks).toEqual([]);
        const retriedUndo = yield* store.update(root, undo, author);
        expect(retriedUndo.status).toBe("ok");
        expect((yield* store.get(root)).revision).toBe(5);
        expect((yield* store.get(root)).blocks).toEqual([]);

        const restoredClear = yield* store.update(
          root,
          { kind: "undo", expectedRevision: 5, requestId: "undo-clear" },
          author,
        );
        expect(restoredClear.snapshot.revision).toBe(6);
        expect(restoredClear.snapshot.blocks).toEqual(original);
      }).pipe(Effect.provide(storeLayer())),
  );

  it.effect("allows only one of two concurrent replacements at the same revision", () =>
    Effect.gen(function* () {
      const store = yield* ThreadMemoryStore.ThreadMemoryStore;
      yield* store.update(root, { kind: "append", requestId: "base", text: "original" }, author);
      const results = yield* Effect.forEach(
        ["first", "second"],
        (text) =>
          store.update(
            root,
            { kind: "replace", expectedRevision: 1, requestId: text, text },
            author,
          ),
        { concurrency: "unbounded" },
      );
      expect(results.map((result) => result.status).sort()).toEqual(["ok", "revision_conflict"]);
      const snapshot = yield* store.get(root);
      expect(snapshot.revision).toBe(2);
      expect(["first", "second"]).toContain(snapshot.blocks[0]?.text);
      expect(results.find((result) => result.status === "revision_conflict")?.snapshot).toEqual(
        snapshot,
      );
    }).pipe(Effect.provide(storeLayer())),
  );

  it.effect("rejects notes over the UTF-8 capacity without changing existing blocks", () =>
    Effect.gen(function* () {
      const store = yield* ThreadMemoryStore.ThreadMemoryStore;
      yield* store.update(
        root,
        { kind: "append", requestId: "base", text: "a".repeat(40 * 1024) },
        author,
      );
      const original = yield* store.get(root);
      const tooLargeAppend = yield* Effect.result(
        store.update(
          root,
          { kind: "append", requestId: "too-large-append", text: "界".repeat(9 * 1024) },
          author,
        ),
      );
      expect(tooLargeAppend._tag).toBe("Failure");
      const tooLargeReplace = yield* Effect.result(
        store.update(
          root,
          {
            kind: "replace",
            expectedRevision: original.revision,
            requestId: "too-large-replace",
            text: "界".repeat(22_000),
          },
          author,
        ),
      );
      expect(tooLargeReplace._tag).toBe("Failure");
      expect(yield* store.get(root)).toEqual(original);
      const next = yield* store.update(
        root,
        { kind: "append", requestId: "small", text: "safe" },
        author,
      );
      expect(next.snapshot.revision).toBe(original.revision + 1);
      expect(next.snapshot.blocks.map((block) => block.text)).toEqual([
        "a".repeat(40 * 1024),
        "safe",
      ]);
    }).pipe(Effect.provide(storeLayer())),
  );

  it.effect(
    "creates storage only on first write and reloads notes, retries, and undo after reopening",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const file = path.join(config.stateDir, "collab-memory.sqlite");
        expect(yield* fs.exists(file)).toBe(false);

        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* ThreadMemoryStore.ThreadMemoryStore;
            const empty = yield* store.get(root);
            expect(empty.revision).toBe(0);
            expect(empty.blocks).toEqual([]);
            expect(yield* fs.exists(file)).toBe(false);
            yield* store.update(root, { kind: "append", requestId: "first", text: "one" }, author);
            yield* store.update(root, { kind: "append", requestId: "second", text: "two" }, author);
            expect(yield* fs.exists(file)).toBe(true);
          }).pipe(Effect.provide(Layer.fresh(ThreadMemoryStore.layer))),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* ThreadMemoryStore.ThreadMemoryStore;
            const persisted = yield* store.get(root);
            expect(persisted.revision).toBe(2);
            expect(persisted.blocks.map((block) => block.text)).toEqual(["one", "two"]);
            yield* store.update(root, { kind: "append", requestId: "second", text: "two" }, author);
            expect((yield* store.get(root)).revision).toBe(2);
            const undone = yield* store.update(
              root,
              { kind: "undo", expectedRevision: 2, requestId: "undo" },
              author,
            );
            expect(undone.snapshot.revision).toBe(3);
            expect(undone.snapshot.blocks.map((block) => block.text)).toEqual(["one"]);
          }).pipe(Effect.provide(Layer.fresh(ThreadMemoryStore.layer))),
        );

        yield* Effect.scoped(
          Effect.gen(function* () {
            const store = yield* ThreadMemoryStore.ThreadMemoryStore;
            const snapshot = yield* store.get(root);
            expect(snapshot.revision).toBe(3);
            expect(snapshot.blocks.map((block) => block.text)).toEqual(["one"]);
          }).pipe(Effect.provide(Layer.fresh(ThreadMemoryStore.layer))),
        );
      }).pipe(Effect.provide(configLayer())),
  );
});
