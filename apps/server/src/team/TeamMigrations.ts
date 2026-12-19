import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

export class UnsupportedTeamDatabaseVersion extends Schema.TaggedError<UnsupportedTeamDatabaseVersion>()(
  "UnsupportedTeamDatabaseVersion",
  { version: Schema.Number },
) {
  override get message() {
    return `Unsupported team database version ${this.version}.`;
  }
}

// Early v2 databases already contain runtime_json but predate immutable history.
const ensureHistory = Effect.fn("TeamMigrations.ensureHistory")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`CREATE TABLE IF NOT EXISTS team_attempt_history (
    team_id TEXT NOT NULL REFERENCES team_runs(team_id),
    attempt_seq INTEGER NOT NULL,
    node_id TEXT NOT NULL,
    attempt INTEGER NOT NULL,
    record_json TEXT NOT NULL,
    PRIMARY KEY (team_id, attempt_seq),
    UNIQUE (team_id, node_id, attempt)
  ) STRICT`;
  yield* sql`CREATE TABLE IF NOT EXISTS team_timeline_events (
    team_id TEXT NOT NULL REFERENCES team_runs(team_id),
    seq INTEGER NOT NULL,
    event_json TEXT NOT NULL,
    PRIMARY KEY (team_id, seq)
  ) STRICT`;
});

export const migrate = Effect.fn("TeamMigrations.migrate")(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`PRAGMA busy_timeout = 5000`;
  yield* sql`PRAGMA foreign_keys = ON`;
  yield* sql`PRAGMA journal_mode = WAL`;
  yield* sql.withTransaction(
    Effect.gen(function* () {
      const [row] = yield* sql<{ user_version: number }>`PRAGMA user_version`;
      const version = row?.user_version ?? -1;
      if (version === 2) return yield* ensureHistory();
      if (version === 1) {
        yield* sql`ALTER TABLE team_runs ADD COLUMN runtime_json TEXT`;
        yield* ensureHistory();
        yield* sql`PRAGMA user_version = 2`;
        return;
      }
      if (version !== 0) return yield* new UnsupportedTeamDatabaseVersion({ version });

      yield* sql`CREATE TABLE team_runs (
          team_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          status TEXT NOT NULL,
          req_version INTEGER NOT NULL,
          revision INTEGER NOT NULL,
          seq INTEGER NOT NULL,
          created_at TEXT NOT NULL,
          after_turn_item_id TEXT,
          anchor_run_id TEXT,
          summary_json TEXT NOT NULL,
          snapshot_json TEXT NOT NULL,
          runtime_json TEXT
        ) STRICT`;
      yield* sql`CREATE UNIQUE INDEX team_active_run ON team_runs(thread_id)
          WHERE status NOT IN ('completed', 'cancelled', 'failed')`;
      yield* sql`CREATE INDEX team_run_anchors ON team_runs
          (thread_id, created_at DESC, team_id, status, after_turn_item_id, anchor_run_id)`;

      yield* sql`CREATE TABLE team_proposals (
          proposal_id TEXT PRIMARY KEY,
          thread_id TEXT NOT NULL,
          team_id TEXT REFERENCES team_runs(team_id),
          status TEXT NOT NULL,
          created_at TEXT NOT NULL,
          after_turn_item_id TEXT,
          anchor_run_id TEXT,
          proposal_json TEXT NOT NULL
        ) STRICT`;
      yield* sql`CREATE INDEX team_proposal_anchors ON team_proposals
          (thread_id, created_at DESC, proposal_id, status, team_id, after_turn_item_id, anchor_run_id)`;

      yield* sql`CREATE TABLE team_revisions (
          team_id TEXT NOT NULL REFERENCES team_runs(team_id),
          revision INTEGER NOT NULL,
          req_version INTEGER NOT NULL,
          ledger_json TEXT NOT NULL,
          dag_json TEXT NOT NULL,
          PRIMARY KEY(team_id, revision)
        ) STRICT`;
      yield* sql`CREATE TABLE team_attempts (
          team_id TEXT NOT NULL REFERENCES team_runs(team_id),
          node_id TEXT NOT NULL,
          attempt INTEGER NOT NULL,
          state_json TEXT NOT NULL,
          PRIMARY KEY(team_id, node_id, attempt)
        ) STRICT`;
      yield* sql`CREATE TABLE team_effects (
          team_id TEXT NOT NULL REFERENCES team_runs(team_id),
          effect_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          kind TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          completed INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(team_id, effect_id)
        ) STRICT`;
      yield* sql`CREATE INDEX team_pending_effects ON team_effects(team_id, seq) WHERE completed = 0`;

      // A proposal can precede a run. Both share the parent's replay cursor and request namespace.
      yield* sql`CREATE TABLE team_events (
          thread_id TEXT NOT NULL,
          seq INTEGER NOT NULL,
          team_id TEXT REFERENCES team_runs(team_id),
          request_id TEXT,
          event_json TEXT NOT NULL,
          PRIMARY KEY(thread_id, seq),
          UNIQUE(thread_id, request_id)
        ) STRICT`;
      yield* sql`CREATE INDEX team_run_events ON team_events(team_id, seq)`;
      yield* sql`CREATE TABLE team_artifacts (
          team_id TEXT NOT NULL REFERENCES team_runs(team_id),
          artifact_id TEXT NOT NULL,
          kind TEXT NOT NULL CHECK (kind IN ('gates', 'patches', 'reports', 'conflicts')),
          PRIMARY KEY(team_id, artifact_id)
        ) STRICT`;
      yield* ensureHistory();
      yield* sql`PRAGMA user_version = 2`;
    }),
  );
});
