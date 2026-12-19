import { WorkbenchRpcError } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/sql/SqlClient";

export const migrate = Effect.fn("WorkbenchMigrations.migrate")(function* (
  sql: SqlClient.SqlClient,
) {
  yield* sql`PRAGMA busy_timeout=5000`;
  yield* sql`PRAGMA journal_mode=WAL`;
  yield* sql`PRAGMA foreign_keys=ON`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      if (row?.user_version === 1) return;
      if (row?.user_version !== 0)
        return yield* new WorkbenchRpcError({
          code: "unavailable",
          message: "Unsupported workbench database version.",
        });
      yield* sql`CREATE TABLE specs(thread_id TEXT PRIMARY KEY,id TEXT UNIQUE NOT NULL,project_id TEXT NOT NULL,title TEXT NOT NULL,revision INTEGER NOT NULL,seq INTEGER NOT NULL,updated_at TEXT NOT NULL) STRICT`;
      yield* sql`CREATE TABLE spec_blocks(thread_id TEXT NOT NULL REFERENCES specs,block_id TEXT NOT NULL,version INTEGER NOT NULL,data TEXT NOT NULL,PRIMARY KEY(thread_id,block_id)) STRICT`;
      yield* sql`CREATE TABLE spec_changes(thread_id TEXT NOT NULL REFERENCES specs,block_id TEXT NOT NULL,version INTEGER NOT NULL,data TEXT NOT NULL,block TEXT NOT NULL,PRIMARY KEY(thread_id,block_id,version)) STRICT`;
      yield* sql`CREATE TABLE spec_proposals(thread_id TEXT NOT NULL REFERENCES specs,id TEXT PRIMARY KEY,status TEXT NOT NULL,data TEXT NOT NULL) STRICT`;
      yield* sql`CREATE INDEX proposals_by_thread ON spec_proposals(thread_id,status)`;
      yield* sql`CREATE TABLE waves(thread_id TEXT NOT NULL REFERENCES specs,id TEXT PRIMARY KEY,revision INTEGER NOT NULL,status TEXT NOT NULL,data TEXT NOT NULL,context TEXT NOT NULL) STRICT`;
      yield* sql`CREATE INDEX waves_by_thread ON waves(thread_id,status)`;
      yield* sql`CREATE TABLE attempts(wave_id TEXT NOT NULL REFERENCES waves(id),id TEXT PRIMARY KEY,slot_id TEXT NOT NULL,generation INTEGER NOT NULL,child_thread_id TEXT UNIQUE,status TEXT NOT NULL,data TEXT NOT NULL,UNIQUE(wave_id,slot_id,generation)) STRICT`;
      yield* sql`CREATE TABLE artifacts(thread_id TEXT NOT NULL REFERENCES specs,id TEXT PRIMARY KEY,kind TEXT NOT NULL,body TEXT NOT NULL) STRICT`;
      yield* sql`CREATE TABLE actions(thread_id TEXT NOT NULL REFERENCES specs,id TEXT PRIMARY KEY,data TEXT NOT NULL) STRICT`;
      yield* sql`CREATE INDEX actions_by_thread ON actions(thread_id)`;
      yield* sql`CREATE TABLE effects(attempt_id TEXT PRIMARY KEY REFERENCES attempts(id),kind TEXT NOT NULL,generation INTEGER NOT NULL) STRICT`;
      yield* sql`CREATE TABLE events(seq INTEGER PRIMARY KEY,thread_id TEXT NOT NULL REFERENCES specs,thread_seq INTEGER NOT NULL,data TEXT NOT NULL,UNIQUE(thread_id,thread_seq)) STRICT`;
      yield* sql`CREATE TABLE receipts(thread_id TEXT NOT NULL,request_id TEXT NOT NULL,request_digest TEXT NOT NULL,result TEXT NOT NULL,PRIMARY KEY(thread_id,request_id)) STRICT`;
      yield* sql`PRAGMA user_version=1`;
    }),
  );
});
