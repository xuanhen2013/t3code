import * as NodeSqlite from "node:sqlite";
import type { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  TaskCardContent,
  TaskLoopError,
  TaskLoopProjectRecipe,
  TaskLoopRun,
  type TaskLoopConfig,
  type TaskLoopEvent,
  type TaskLoopSnapshot,
  type TaskLoopStep,
} from "@t3tools/contracts/taskLoop";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ProtectionManifest } from "./TaskLoopSnapshot.ts";
import * as ServerConfig from "../config.ts";

export interface WorkspaceBaseline {
  readonly manifest?: ProtectionManifest;
  readonly head: string | null;
  readonly branch: string | null;
  readonly staged: readonly string[];
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
}

interface SaveOptions {
  readonly challengeDraft?: string;
  readonly workspace?: string;
  readonly baseline?: WorkspaceBaseline;
  readonly candidateDiff?: string;
  readonly repair?: string;
  readonly authorization?: {
    paths: readonly string[];
    entries: readonly { path: string; entry: string | null }[];
    note?: string;
  };
  readonly rememberRecipe?: boolean | TaskLoopConfig;
  readonly baseCard?: TaskCardContent;
}
type Filter = { readonly projectId?: ProjectId };
type Result<A> = Effect.Effect<A, TaskLoopError>;

export class TaskLoopStore extends Context.Service<
  TaskLoopStore,
  {
    readonly list: (input: Filter) => Result<TaskLoopSnapshot>;
    readonly get: (id: string) => Result<TaskLoopRun | null>;
    readonly getByExecution: (threadId: ThreadId) => Result<TaskLoopRun | null>;
    readonly getByThread: (input: { readonly threadId: ThreadId }) => Result<TaskLoopRun | null>;
    readonly recipe: (projectId: ProjectId) => Result<TaskLoopProjectRecipe | null>;
    readonly baseCard: (id: string) => Result<TaskCardContent | null>;
    readonly challengeDraft: (id: string) => Result<string | undefined>;
    readonly repair: (id: string) => Result<string | undefined>;
    readonly manifest: (id: string) => Result<ProtectionManifest | null>;
    readonly approvedTests: (id: string) => Result<ReadonlyMap<string, string | null>>;
    readonly workspace: (id: string) => Result<string | null>;
    readonly recoveryCandidates: Result<readonly TaskLoopRun[]>;
    readonly isProtected: (id: ThreadId) => boolean;
    /** Serialize promotion with the gap between reading the source and saving the first revision. */
    readonly withSourceLock: KeyedLock.KeyedLock<ThreadId>["withLock"];
    readonly save: (
      run: TaskLoopRun,
      expectedRevision: number,
      options?: SaveOptions,
    ) => Result<TaskLoopRun>;
    readonly subscribe: (input: Filter) => Stream.Stream<TaskLoopEvent, TaskLoopError>;
  }
>()("t3/taskLoop/TaskLoopStore") {}

const schema = `
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS runs(
    id TEXT PRIMARY KEY, revision INTEGER NOT NULL, project_id TEXT NOT NULL,
    source TEXT NOT NULL, execution TEXT UNIQUE, phase TEXT NOT NULL,
    workspace TEXT, lease TEXT UNIQUE, base_card TEXT, payload TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS by_project ON runs(project_id);
  CREATE INDEX IF NOT EXISTS by_source ON runs(source);
  CREATE INDEX IF NOT EXISTS by_phase ON runs(phase);
  CREATE UNIQUE INDEX IF NOT EXISTS active_source ON runs(source)
    WHERE phase NOT IN ('completed','failed','cancelled');
  CREATE TABLE IF NOT EXISTS steps(
    run_id TEXT NOT NULL REFERENCES runs(id), revision INTEGER NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY(run_id, revision)
  );
  CREATE TABLE IF NOT EXISTS snapshots(
    run_id TEXT NOT NULL REFERENCES runs(id), revision INTEGER NOT NULL, kind TEXT NOT NULL,
    payload TEXT NOT NULL, PRIMARY KEY(run_id, revision, kind)
  );
  CREATE TABLE IF NOT EXISTS project_recipes(project_id TEXT PRIMARY KEY, payload TEXT NOT NULL);
`;

const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeRun = Schema.decodeUnknownSync(Schema.fromJsonString(TaskLoopRun));
const decodeManifest = Schema.decodeUnknownSync(
  Schema.fromJsonString(Schema.Struct({ manifest: Schema.optionalKey(ProtectionManifest) })),
);
const decodeAuthorization = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({
      entries: Schema.optionalKey(
        Schema.Array(Schema.Struct({ path: Schema.String, entry: Schema.NullOr(Schema.String) })),
      ),
    }),
  ),
);
const decodeRecipe = Schema.decodeUnknownSync(Schema.fromJsonString(TaskLoopProjectRecipe));
const decodeCard = Schema.decodeUnknownSync(Schema.fromJsonString(TaskCardContent));
const isTaskLoopError = Schema.is(TaskLoopError);
const storageError = (cause: unknown) =>
  isTaskLoopError(cause) ? cause : new TaskLoopError({ code: "storage_error" });

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const filename = path.join(stateDir, "task-loop.sqlite");
  const changes = yield* PubSub.unbounded<Extract<TaskLoopEvent, { type: "upsert" }>>();
  const sourceLocks = yield* KeyedLock.make<ThreadId>();
  const protectedThreads = new Set<string>();
  const children = new Map<string, string>();
  const indexChildren = (run: TaskLoopRun, terminal: boolean) => {
    for (const item of run.subtaskRuns ?? []) {
      if (terminal) children.delete(item.executionThreadId);
      else children.set(item.executionThreadId, run.id);
    }
  };
  let db: NodeSqlite.DatabaseSync | undefined;
  yield* Effect.addFinalizer(() => Effect.sync(() => db?.close()));

  const open = () => {
    if (db) return db;
    const connection = new NodeSqlite.DatabaseSync(filename, { timeout: 1000 });
    try {
      connection.exec(schema);
      for (const row of connection
        .prepare(
          "SELECT source,execution,payload FROM runs WHERE phase NOT IN ('completed','failed','cancelled')",
        )
        .all()) {
        protectedThreads.add(String(row.source));
        if (row.execution) protectedThreads.add(String(row.execution));
        indexChildren(decodeRun(row.payload), false);
      }
      db = connection;
      return connection;
    } catch (cause) {
      connection.close();
      throw cause;
    }
  };
  if (yield* fs.exists(filename).pipe(Effect.mapError(storageError))) {
    yield* Effect.try({ try: open, catch: storageError });
  }
  const read = <A>(query: () => A) => Effect.try({ try: query, catch: storageError });
  const list = Effect.fn("TaskLoopStore.list")(function* ({ projectId }: Filter) {
    return yield* read(() => {
      const where = projectId === undefined ? "" : " WHERE project_id = ?";
      const args = projectId === undefined ? [] : [projectId];
      return {
        runs:
          db
            ?.prepare("SELECT payload FROM runs" + where + " ORDER BY rowid DESC")
            .all(...args)
            .map((row) => decodeRun(row.payload)) ?? [],
        projectRecipes:
          db
            ?.prepare("SELECT payload FROM project_recipes" + where)
            .all(...args)
            .map((row) => decodeRecipe(row.payload)) ?? [],
      };
    });
  });
  const get = (id: string) =>
    read(() => {
      const row = db?.prepare("SELECT payload FROM runs WHERE id=?").get(id);
      return row ? decodeRun(row.payload) : null;
    });
  const getByThread = ({ threadId }: { threadId: ThreadId }) =>
    read(() => {
      const row = db
        ?.prepare(
          "SELECT payload FROM runs WHERE source=? OR execution=? OR id=? ORDER BY rowid DESC LIMIT 1",
        )
        .get(threadId, threadId, children.get(threadId) ?? null);
      return row ? decodeRun(row.payload) : null;
    });

  const save = Effect.fn("TaskLoopStore.save")(function* (
    run: TaskLoopRun,
    expectedRevision: number,
    options: SaveOptions = {},
  ) {
    const workspace =
      options.workspace === undefined
        ? null
        : yield* fs
            .realPath(options.workspace)
            .pipe(Effect.mapError(TaskLoopError.redact("workspace_unavailable")));
    if (run.revision !== expectedRevision + 1)
      return yield* new TaskLoopError({ code: "revision_conflict" });
    const projectRecipe = options.rememberRecipe
      ? {
          projectId: run.projectId,
          config: options.rememberRecipe === true ? run.config : options.rememberRecipe,
          updatedAt: run.updatedAt,
        }
      : undefined;
    if (!db)
      yield* fs.makeDirectory(stateDir, { recursive: true }).pipe(Effect.mapError(storageError));
    const write = Effect.try({
      try: () => {
        const connection = open();
        const { id, revision, phase, sourceThreadId: source, executionThreadId: execution } = run;
        const terminal = phase === "completed" || phase === "failed" || phase === "cancelled";
        const baseCard = options.baseCard ? encode(options.baseCard) : null;
        const payload = encode(run);
        connection.exec("BEGIN IMMEDIATE");
        try {
          const old = connection
            .prepare("SELECT revision,workspace,source,execution,project_id FROM runs WHERE id=?")
            .get(id);
          if (
            (old?.revision ?? 0) !== expectedRevision ||
            (old &&
              (old.source !== source ||
                old.project_id !== run.projectId ||
                (old.execution && old.execution !== execution)))
          ) {
            throw new TaskLoopError({ code: "revision_conflict" });
          }
          // A challenge pins the source. Only the first dispatch may bind a different checkout.
          if (
            old?.workspace &&
            workspace &&
            old.workspace !== workspace &&
            (run.reviewOrigin || old.execution || !execution)
          )
            throw new TaskLoopError({ code: "workspace_changed" });
          const preparing =
            phase === "developing" && run.statusReason.code === "preparing_workspace";
          if (
            preparing &&
            (!execution ||
              !run.branch ||
              !run.config.useWorktree ||
              (old?.execution && old.workspace))
          )
            throw new TaskLoopError({ code: "invalid_phase" });
          const root = preparing ? null : (workspace ?? old?.workspace ?? null);
          const lease =
            phase === "developing" ||
            phase === "checking" ||
            phase === "reviewing" ||
            phase === "delivering" ||
            phase === "awaiting_decision"
              ? root
              : null;
          if (phase === "developing" && !lease && !preparing)
            throw new TaskLoopError({ code: "workspace_unavailable" });
          const leases = lease ? [lease] : [];
          if (lease && phase === "developing" && !run.messageId) {
            for (const item of run.subtaskRuns ?? []) {
              if (item.worktreePath) leases.push(item.worktreePath);
            }
          }
          if (
            new Set(leases).size !== leases.length ||
            leases.some(
              (path) =>
                connection.prepare("SELECT 1 FROM runs WHERE lease=? AND id<>?").get(path, id) ||
                connection
                  .prepare(
                    "SELECT 1 FROM runs r, json_each(r.payload, '$.subtaskRuns') s " +
                      "WHERE r.phase='developing' AND r.id<>? AND r.lease IS NOT NULL AND json_extract(r.payload,'$.messageId') IS NULL AND json_extract(s.value,'$.worktreePath')=? LIMIT 1",
                  )
                  .get(id, path),
            )
          ) {
            throw new TaskLoopError({ code: "workspace_busy" });
          }
          if (!old) {
            const inserted = connection
              .prepare(
                "INSERT OR IGNORE INTO runs(id,revision,project_id,source,execution,phase,workspace,lease,base_card,payload) VALUES (?,?,?,?,?,?,?,?,?,?)",
              )
              .run(
                id,
                revision,
                run.projectId,
                source,
                execution,
                phase,
                root,
                lease,
                baseCard,
                payload,
              );
            if (!inserted.changes) throw new TaskLoopError({ code: "revision_conflict" });
          } else {
            const result = connection
              .prepare(
                "UPDATE runs SET revision=?,execution=?,phase=?,workspace=?,lease=?,base_card=coalesce(?,base_card),payload=? WHERE id=? AND revision=?",
              )
              .run(
                revision,
                execution,
                phase,
                root,
                lease,
                baseCard,
                payload,
                id,
                expectedRevision,
              );
            if (!result.changes) throw new TaskLoopError({ code: "revision_conflict" });
          }
          const step: TaskLoopStep = {
            runId: id,
            revision,
            phase,
            statusReason: run.statusReason,
            commandId: run.commandId,
            messageId: run.messageId,
            cardDigest: run.card?.cardDigest ?? null,
            createdAt: run.updatedAt,
          };
          connection.prepare("INSERT INTO steps VALUES (?,?,?)").run(id, revision, encode(step));
          if (options.challengeDraft)
            connection
              .prepare("INSERT INTO snapshots VALUES (?,?,'draft',?)")
              .run(id, revision, options.challengeDraft);
          if (terminal || run.card)
            connection.prepare("DELETE FROM snapshots WHERE run_id=? AND kind='draft'").run(id);
          if (options.baseline)
            connection
              .prepare("INSERT INTO snapshots VALUES (?,?,'baseline',?)")
              .run(id, revision, encode(options.baseline));
          if (options.repair)
            connection
              .prepare("INSERT INTO snapshots VALUES (?,?,'repair',?)")
              .run(id, revision, options.repair);
          if (terminal)
            connection.prepare("DELETE FROM snapshots WHERE run_id=? AND kind='repair'").run(id);
          if (options.candidateDiff !== undefined && run.latestSnapshot)
            connection
              .prepare("INSERT INTO snapshots VALUES (?,?,'candidate',?)")
              .run(id, revision, encode({ ...run.latestSnapshot, diff: options.candidateDiff }));
          if (options.authorization)
            connection
              .prepare("INSERT INTO snapshots VALUES (?,?,'authorization',?)")
              .run(id, revision, encode(options.authorization));
          if (projectRecipe)
            connection
              .prepare(
                "INSERT INTO project_recipes VALUES (?,?) ON CONFLICT(project_id) DO UPDATE SET payload=excluded.payload",
              )
              .run(run.projectId, encode(projectRecipe));
          connection.exec("COMMIT");
        } catch (cause) {
          connection.exec("ROLLBACK");
          throw cause;
        }
        indexChildren(run, terminal);
        for (const thread of [source, execution]) {
          if (!thread) continue;
          if (
            terminal &&
            !connection
              .prepare(
                "SELECT 1 FROM runs WHERE (source=? OR execution=?) AND phase NOT IN ('completed','failed','cancelled') LIMIT 1",
              )
              .get(thread, thread)
          )
            protectedThreads.delete(thread);
          else protectedThreads.add(thread);
        }
      },
      catch: storageError,
    });
    yield* write.pipe(
      Effect.andThen(
        PubSub.publish(changes, {
          type: "upsert" as const,
          run,
          ...(projectRecipe ? { projectRecipe } : {}),
        }),
      ),
      Effect.uninterruptible,
    );
    return run;
  });
  return TaskLoopStore.of({
    save,
    list,
    get,
    getByThread,
    getByExecution: Effect.fn("TaskLoopStore.getByExecution")((threadId: ThreadId) =>
      read(() => {
        const row = db
          ?.prepare("SELECT payload FROM runs WHERE execution=? OR id=?")
          .get(threadId, children.get(threadId) ?? null);
        return row ? decodeRun(row.payload) : null;
      }),
    ),
    isProtected: (id) => protectedThreads.has(id) || children.has(id),
    withSourceLock: sourceLocks.withLock,
    challengeDraft: Effect.fn("TaskLoopStore.challengeDraft")((id: string) =>
      read(() => {
        const text = db
          ?.prepare("SELECT payload FROM snapshots WHERE run_id=? AND kind='draft'")
          .get(id)?.payload;
        return typeof text === "string" ? text : undefined;
      }),
    ),
    repair: Effect.fn("TaskLoopStore.repair")((id: string) =>
      read(() => {
        const value = db
          ?.prepare(
            "SELECT payload FROM snapshots WHERE run_id=? AND kind='repair' ORDER BY revision DESC LIMIT 1",
          )
          .get(id)?.payload;
        return typeof value === "string" ? value : undefined;
      }),
    ),
    manifest: Effect.fn("TaskLoopStore.manifest")((id: string) =>
      read(() => {
        const row = db
          ?.prepare(
            "SELECT payload FROM snapshots WHERE run_id=? AND kind='baseline' ORDER BY revision LIMIT 1",
          )
          .get(id);
        return row ? (decodeManifest(row.payload).manifest ?? null) : null;
      }),
    ),
    approvedTests: Effect.fn("TaskLoopStore.approvedTests")((id: string) =>
      read(() => {
        const approved = new Map<string, string | null>();
        const rows = db
          ?.prepare(
            "SELECT payload FROM snapshots WHERE run_id=? AND kind='authorization' ORDER BY revision",
          )
          .all(id);
        for (const row of rows ?? []) {
          for (const { path, entry } of decodeAuthorization(row.payload).entries ?? [])
            approved.set(path, entry);
        }
        return approved;
      }),
    ),
    workspace: Effect.fn("TaskLoopStore.workspace")((id: string) =>
      read(() => {
        const root = db?.prepare("SELECT workspace FROM runs WHERE id=?").get(id)?.workspace;
        return typeof root === "string" ? root : null;
      }),
    ),
    recipe: Effect.fn("TaskLoopStore.recipe")((projectId: ProjectId) =>
      read(() => {
        const row = db
          ?.prepare("SELECT payload FROM project_recipes WHERE project_id=?")
          .get(projectId);
        return row ? decodeRecipe(row.payload) : null;
      }),
    ),
    baseCard: Effect.fn("TaskLoopStore.baseCard")((id: string) =>
      read(() => {
        const card = db?.prepare("SELECT base_card FROM runs WHERE id=?").get(id)?.base_card;
        return card ? decodeCard(card) : null;
      }),
    ),
    recoveryCandidates: read(
      () =>
        db
          ?.prepare(
            "SELECT payload FROM runs WHERE phase IN ('challenging','developing','checking','reviewing','delivering')",
          )
          .all()
          .map((row) => decodeRun(row.payload)) ?? [],
    ),
    subscribe: (input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const subscription = yield* PubSub.subscribe(changes);
          const snapshot = yield* list(input);
          return Stream.make({ type: "snapshot" as const, ...snapshot }).pipe(
            Stream.concat(
              Stream.fromSubscription(subscription).pipe(
                Stream.filter(
                  (event) =>
                    input.projectId === undefined || event.run.projectId === input.projectId,
                ),
              ),
            ),
          );
        }),
      ),
  });
});

export const layer = Layer.effect(TaskLoopStore, make);
