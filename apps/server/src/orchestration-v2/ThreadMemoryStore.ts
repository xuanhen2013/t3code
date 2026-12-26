import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { canonicalJsonDigest } from "@t3tools/contracts/canonicalDigest";
import {
  MemoryBlock,
  ThreadMemoryError,
  type ThreadMemoryChange,
  type ThreadMemorySnapshot,
  type ThreadMemoryUpdateResult,
} from "@t3tools/contracts/threadMemory";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";

const blocksCodec = Schema.fromJsonString(Schema.toCodecJson(Schema.Array(MemoryBlock)));
const decodeBlocks = Schema.decodeUnknownEffect(blocksCodec);
const encodeBlocks = Schema.encodeEffect(blocksCodec);
const empty: ThreadMemorySnapshot = { revision: 0, blocks: [], canUndo: false };
const maxBytes = 64 * 1024;
type Author = Pick<MemoryBlock, "author" | "authorDriverKind" | "sourceThreadId" | "sourceTaskId">;

export function memoryMarkdown(blocks: readonly MemoryBlock[]): string {
  return blocks.map((block) => block.text).join("\n\n");
}

export class ThreadMemoryStore extends Context.Service<
  ThreadMemoryStore,
  {
    readonly get: (root: ThreadId) => Effect.Effect<ThreadMemorySnapshot, ThreadMemoryError>;
    readonly update: (
      root: ThreadId,
      change: ThreadMemoryChange,
      author: Author,
    ) => Effect.Effect<ThreadMemoryUpdateResult & { readonly changed: boolean }, ThreadMemoryError>;
  }
>()("t3/orchestration-v2/ThreadMemoryStore") {}

// Neither codec failures nor SQL errors (which can carry bindings) may expose the document.
const isMemoryError = Schema.is(ThreadMemoryError);
const safeError = (error: unknown) =>
  isMemoryError(error) ? error : new ThreadMemoryError({ code: "unavailable" });

const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const filename = path.join(stateDir, "collab-memory.sqlite");
  let opened = false;
  const database = yield* Effect.cached(
    Effect.gen(function* () {
      yield* fs.makeDirectory(stateDir, { recursive: true });
      const context = yield* Layer.buildWithScope(NodeSqliteClient.layer({ filename }), scope);
      const sql = Context.get(context, SqlClient.SqlClient);
      yield* sql`CREATE TABLE IF NOT EXISTS memory_documents (
      root_thread_id TEXT PRIMARY KEY, revision INTEGER NOT NULL,
      blocks_json TEXT NOT NULL, previous_blocks_json TEXT, updated_at TEXT NOT NULL
    )`;
      yield* sql`CREATE TABLE IF NOT EXISTS memory_operations (
      root_thread_id TEXT NOT NULL, request_id TEXT NOT NULL,
      revision INTEGER NOT NULL, payload_digest TEXT NOT NULL,
      PRIMARY KEY (root_thread_id, request_id)
    )`;
      opened = true;
      return sql;
    }),
  );

  const load = Effect.fn("ThreadMemoryStore.load")(function* (
    sql: SqlClient.SqlClient,
    root: ThreadId,
  ) {
    const [row] = yield* sql<{
      revision: number;
      blocks_json: string;
      previous_blocks_json: string | null;
    }>`
      SELECT revision, blocks_json, previous_blocks_json FROM memory_documents WHERE root_thread_id = ${root}`;
    const snapshot =
      row === undefined
        ? empty
        : {
            revision: row.revision,
            blocks: yield* decodeBlocks(row.blocks_json),
            canUndo: row.previous_blocks_json !== null,
          };
    return { snapshot, current: row?.blocks_json ?? "[]", previous: row?.previous_blocks_json };
  });

  const get = Effect.fn("ThreadMemoryStore.get")(function* (root: ThreadId) {
    if (!opened && !(yield* fs.exists(filename))) return empty;
    return (yield* load(yield* database, root)).snapshot;
  }, Effect.mapError(safeError));

  const update = Effect.fn("ThreadMemoryStore.update")(function* (
    root: ThreadId,
    change: ThreadMemoryChange,
    author: Author,
  ) {
    if ("text" in change && Buffer.byteLength(change.text) > maxBytes) {
      return yield* new ThreadMemoryError({ code: "too_large" });
    }
    if (change.kind === "append" && !change.text.trim()) {
      return yield* new ThreadMemoryError({ code: "empty_text" });
    }
    const digest = canonicalJsonDigest(change);
    const sql = yield* database;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const { snapshot, current, previous } = yield* load(sql, root);
        const [receipt] = yield* sql<{ payload_digest: string }>`
        SELECT payload_digest FROM memory_operations
        WHERE root_thread_id = ${root} AND request_id = ${change.requestId}`;
        if (receipt) {
          if (receipt.payload_digest !== digest)
            return yield* new ThreadMemoryError({ code: "request_mismatch" });
          return { status: "ok" as const, snapshot, changed: false };
        }
        if (change.kind !== "append" && change.expectedRevision !== snapshot.revision) {
          return { status: "revision_conflict" as const, snapshot, changed: false };
        }
        const revision = snapshot.revision + 1;
        const now = yield* DateTime.now;
        let blocks: readonly MemoryBlock[] = [];
        if (change.kind === "undo") {
          if (previous == null) return yield* new ThreadMemoryError({ code: "nothing_to_undo" });
          blocks = yield* decodeBlocks(previous);
        } else if ("text" in change && change.text.trim()) {
          const block = {
            ...author,
            id: String(revision),
            revision,
            createdAt: now,
            text: change.text,
          };
          blocks = change.kind === "append" ? [...snapshot.blocks, block] : [block];
        }
        if (Buffer.byteLength(memoryMarkdown(blocks)) > maxBytes) {
          return yield* new ThreadMemoryError({ code: "too_large" });
        }
        const encoded = yield* encodeBlocks(blocks);
        const canUndo = change.kind !== "undo";
        yield* sql`INSERT INTO memory_documents
        (root_thread_id, revision, blocks_json, previous_blocks_json, updated_at)
        VALUES (${root}, ${revision}, ${encoded}, ${canUndo ? current : null}, ${DateTime.formatIso(now)})
        ON CONFLICT(root_thread_id) DO UPDATE SET revision = excluded.revision,
          blocks_json = excluded.blocks_json, previous_blocks_json = excluded.previous_blocks_json,
          updated_at = excluded.updated_at`;
        yield* sql`INSERT INTO memory_operations (root_thread_id, request_id, revision, payload_digest)
        VALUES (${root}, ${change.requestId}, ${revision}, ${digest})`;
        return { status: "ok" as const, snapshot: { revision, blocks, canUndo }, changed: true };
      }),
    );
  }, Effect.mapError(safeError));

  return ThreadMemoryStore.of({ get, update });
});

export const layer = Layer.effect(ThreadMemoryStore, make);
