import {
  Attempt,
  ModelSelection,
  ModelIdentity,
  BuildGate,
  BuildSlice,
  TeamIntegrationState,
  AuditFinding,
  Opinion,
  PendingAction,
  ProviderInteractionMode,
  RuntimeMode,
  SkillRef,
  SpecBlock,
  SpecProposal,
  Wave,
  WorkbenchMutationResult,
  WorkbenchRpcError,
  type AttemptSummary,
  type ProjectId,
  type Spec,
  type ThreadId,
  type WaveSummary,
  type WorkbenchArtifactKind,
  type WorkbenchFrame,
  type WorkbenchGetResult,
  type WorkbenchIndexEntry,
  type WorkbenchReadArtifactInput,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import type { SpecEdit } from "@t3tools/shared/workbench";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as ServerConfig from "../config.ts";
import { utf8Page } from "../team/TeamArtifacts.ts";
import { digestText, uniqueId } from "../team/TeamIdentity.ts";
import { migrate } from "./WorkbenchMigrations.ts";

const Participant = Schema.Struct({
  model: ModelSelection,
  modelIdentity: ModelIdentity,
  readOnly: Attempt.fields.readOnly,
});
const Stamp = Schema.Struct({
  head: Schema.String,
  index: Schema.String,
  tree: Schema.String,
  all: Schema.String,
});
const BuildPlan = Schema.Struct({
  checkout: Schema.Struct({
    canonicalRepoRoot: Schema.String,
    parentCheckoutPath: Schema.String,
    branch: Schema.String,
    baseHeadSha: Schema.String,
  }),
  slices: Schema.Array(BuildSlice),
  gateTemplate: Schema.optionalKey(BuildGate),
  participants: Schema.Array(Participant),
  reviewer: Participant,
  stamps: Schema.Record(Schema.String, Stamp),
  fingerprints: Schema.Array(Schema.String),
  staleSlices: Schema.optionalKey(Schema.Array(Schema.String)),
  findings: Schema.Array(AuditFinding),
  composition: Schema.optionalKey(
    Schema.Struct({
      forSlice: Schema.optionalKey(Schema.String),
      id: Schema.String,
      ids: Schema.Array(Schema.String),
      index: Schema.Int,
      integration: Schema.optionalKey(
        Schema.Struct({
          ...TeamIntegrationState.fields,
          preservedIndex: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  ),
  approval: Schema.optionalKey(PendingAction),
  publishIntent: Schema.optionalKey(Schema.String),
});
export type BuildPlan = typeof BuildPlan.Type;
const ArenaPlan = Schema.Struct({
  checkout: BuildPlan.fields.checkout,
  participants: BuildPlan.fields.participants,
  stamps: BuildPlan.fields.stamps,
  publishIntent: BuildPlan.fields.publishIntent,
  approvals: Schema.Record(Schema.String, PendingAction),
  gateTemplate: BuildGate,
  allowedPaths: Schema.Array(Schema.String),
  requireDiversity: Schema.Boolean,
  retiring: Schema.optionalKey(Schema.Boolean),
  released: Schema.optionalKey(Schema.Boolean),
});
const WaveContext = Schema.Struct({
  cwd: Schema.String,
  packet: Schema.String,
  build: Schema.optionalKey(BuildPlan),
  arena: Schema.optionalKey(ArenaPlan),
  skills: Schema.Array(SkillRef),
  human: Schema.Boolean,
  grant: Schema.Struct({
    runtimeMode: RuntimeMode,
    interactionMode: ProviderInteractionMode,
    tools: Schema.Array(Schema.String),
  }),
});
export type WaveContext = typeof WaveContext.Type;
export interface WorkbenchRequest {
  readonly threadId: ThreadId;
  readonly requestId: string;
  readonly requestDigest: string;
}
export interface WorkbenchEffect {
  readonly threadId: ThreadId;
  readonly waveId: string;
  readonly attemptId: string;
  readonly generation: number;
  readonly kind: "dispatch" | "cleanup";
}
export interface State {
  readonly spec: Spec;
  readonly at: string;
  readonly id: string;
  readonly wave?: Wave;
  readonly context?: WaveContext;
  readonly attempts: readonly Attempt[];
  readonly actions: readonly PendingAction[];
  readonly proposals: readonly SpecProposal[];
  readonly base: SpecBlock | null;
  readonly opinions: ReadonlyMap<string, Opinion>;
}
export interface Transition {
  readonly edits?: readonly SpecEdit[];
  readonly wave?: Wave;
  readonly context?: WaveContext;
  readonly attempts?: readonly Attempt[];
  readonly action?: PendingAction;
  readonly waveActions?: readonly PendingAction[];
  readonly removeAction?: string;
  readonly proposal?: SpecProposal;
  readonly artifact?: {
    readonly id: string;
    readonly kind: WorkbenchArtifactKind;
    readonly body: string;
  };
  readonly markdown?: string;
}
interface Resource {
  readonly threadId: ThreadId;
  readonly projectId: ProjectId;
  readonly waveId?: string;
  readonly block?: { blockId: string; expectedBlockVersion: number };
  readonly request?: WorkbenchRequest;
}
type Delta = Extract<WorkbenchFrame, { type: "delta" }>;
type Notice = { index: Extract<WorkbenchFrame, { type: "index_delta" }>; delta: Delta };
type Row = { data: string };
interface SpecRow {
  id: string;
  thread_id: ThreadId;
  project_id: ProjectId;
  title: string;
  revision: number;
  seq: number;
}
const isWorkbenchError = Schema.is(WorkbenchRpcError);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const failure = (error: unknown) =>
  isWorkbenchError(error)
    ? error
    : new WorkbenchRpcError({ code: "unavailable", message: "Workbench operation failed." });
export function canonicalDigest(value: unknown): string {
  return digestText(
    JSON.stringify(value, (_key, child: unknown) =>
      child !== null && typeof child === "object" && !Array.isArray(child)
        ? Object.fromEntries(Object.entries(child).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
        : child,
    ),
  );
}
function waveSummary({ input, ...wave }: Wave): WaveSummary {
  return { ...wave, target: input.target, artifactIds: input.artifactIds };
}
const attemptSummary = ({ input: _input, ...attempt }: Attempt): AttemptSummary => attempt;
const decodeWave = Schema.decodeSync(Schema.fromJsonString(Wave));
const decodeContext = Schema.decodeSync(Schema.fromJsonString(WaveContext));
const decodeAttempt = Schema.decodeSync(Schema.fromJsonString(Attempt));
const decodeBlock = Schema.decodeSync(Schema.fromJsonString(SpecBlock));
const decodeAction = Schema.decodeSync(Schema.fromJsonString(PendingAction));
const decodeProposal = Schema.decodeSync(Schema.fromJsonString(SpecProposal));
const decodeOpinion = Schema.decodeSync(Schema.fromJsonString(Opinion));
const decodeReceipt = Schema.decodeSync(Schema.fromJsonString(WorkbenchMutationResult));

const specFor = Effect.fn("WorkbenchStore.specFor")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const [row] = yield* sql<SpecRow>`SELECT * FROM specs WHERE thread_id=${threadId}`;
  if (!row) return null;
  const blocks = yield* sql<Row>`SELECT data FROM spec_blocks WHERE thread_id=${threadId}`;
  const spec: Spec = {
    id: row.id,
    ownerThreadId: threadId,
    title: row.title,
    projectId: row.project_id,
    specRevision: row.revision,
    blocks: blocks
      .map((b) => decodeBlock(b.data))
      .sort((a, b) => a.order - b.order || a.blockId.localeCompare(b.blockId)),
  };
  return { seq: row.seq, spec };
});
const pending = Effect.fn("WorkbenchStore.pending")(function* (
  sql: SqlClient.SqlClient,
  threadId: ThreadId,
) {
  const actions = yield* sql<Row>`SELECT data FROM actions WHERE thread_id=${threadId}`;
  const proposals =
    yield* sql<Row>`SELECT data FROM spec_proposals WHERE thread_id=${threadId} AND status='pending'`;
  return {
    actions: actions.map((a) => decodeAction(a.data)),
    proposals: proposals.map((p) => decodeProposal(p.data)),
  };
});
const entries = Effect.fn("WorkbenchStore.entries")(function* (
  sql: SqlClient.SqlClient,
  threadId?: ThreadId,
) {
  const rows = yield* sql<Omit<WorkbenchIndexEntry, "hasSpec">>`
 SELECT thread_id AS threadId,updated_at AS updatedAt,
 (SELECT count(*) FROM waves w WHERE w.thread_id=s.thread_id AND status IN ('queued','running','waiting')) AS activeWaveCount,
 (SELECT count(*) FROM actions a WHERE a.thread_id=s.thread_id) AS pendingActionCount
 FROM specs s ${threadId ? sql`WHERE thread_id=${threadId}` : sql``}`;
  return rows.map((row) => ({ ...row, hasSpec: true }));
});
const receiptFor = Effect.fn("WorkbenchStore.receiptFor")(function* (
  sql: SqlClient.SqlClient,
  request: WorkbenchRequest,
) {
  const [row] = yield* sql<{
    request_digest: string;
    result: string;
  }>`SELECT request_digest,result FROM receipts WHERE thread_id=${request.threadId} AND request_id=${request.requestId}`;
  if (row && row.request_digest !== request.requestDigest)
    return yield* new WorkbenchRpcError({
      code: "request_reused",
      message: "Request ID was already used with different parameters.",
    });
  return row ? decodeReceipt(row.result) : null;
});
const load = Effect.fn("WorkbenchStore.load")(function* (
  sql: SqlClient.SqlClient,
  resource: Resource,
  at: string,
) {
  const { threadId, projectId, waveId, block } = resource;
  const stored = yield* specFor(sql, threadId);
  const id = yield* uniqueId;
  const spec: Spec = stored?.spec ?? {
    id,
    ownerThreadId: threadId,
    projectId,
    title: "Living Spec",
    specRevision: 0,
    blocks: [],
  };
  if (spec.projectId !== projectId)
    return yield* new WorkbenchRpcError({ code: "forbidden", message: "Project mismatch." });
  const [record] = waveId
    ? yield* sql<
        Row & { context: string }
      >`SELECT data,context FROM waves WHERE id=${waveId} AND thread_id=${threadId}`
    : [];
  if (waveId && !record)
    return yield* new WorkbenchRpcError({ code: "not_found", message: "Wave not found." });
  const rows = waveId
    ? yield* sql<Row>`SELECT data FROM attempts WHERE wave_id=${waveId} ORDER BY rowid`
    : [];
  const opinions = new Map<string, Opinion>();
  const wave = record ? decodeWave(record.data) : undefined;
  const target = wave?.input.target;
  const versionedBlock =
    block ??
    (target?.kind === "block" && wave?.waitReasons.includes("user_decision")
      ? { blockId: target.blockId, expectedBlockVersion: wave.input.blockVersions[target.blockId] }
      : undefined);
  const [prior] = versionedBlock?.expectedBlockVersion
    ? yield* sql<{
        block: string;
      }>`SELECT block FROM spec_changes WHERE thread_id=${threadId} AND block_id=${versionedBlock.blockId} AND version=${versionedBlock.expectedBlockVersion}`
    : [];
  if (wave?.kind === "council") {
    const results = yield* sql<{
      id: string;
      body: string;
    }>`SELECT r.id,r.body FROM artifacts r JOIN attempts a ON json_extract(a.data,'$.resultRef')=r.id
 WHERE a.wave_id=${wave.id} AND json_extract(a.data,'$.round')=${wave.round} AND r.kind='opinion'`;
    for (const result of results) opinions.set(result.id, decodeOpinion(result.body));
  }
  const state: State = {
    spec,
    id,
    at,
    ...(record && wave ? { wave, context: decodeContext(record.context) } : {}),
    attempts: rows.map((row) => decodeAttempt(row.data)),
    ...(yield* pending(sql, threadId)),
    base: prior && prior.block !== "null" ? decodeBlock(prior.block) : null,
    opinions,
  };
  return { state, seq: stored?.seq ?? 0 };
});

const commit = Effect.fn("WorkbenchStore.commit")(function* (
  sql: SqlClient.SqlClient,
  state: State,
  change: Transition,
  seq: number,
) {
  const { at } = state;
  const edit = change.edits?.at(-1);
  const spec = edit?.spec ?? state.spec;
  const threadId = spec.ownerThreadId;
  yield* sql`INSERT INTO specs VALUES (${threadId},${spec.id},${spec.projectId},${spec.title},${spec.specRevision},${seq},${at})
 ON CONFLICT(thread_id) DO UPDATE SET title=excluded.title,revision=excluded.revision,seq=excluded.seq,updated_at=excluded.updated_at`;
  for (const { block, removed, change: audit } of change.edits ?? []) {
    if (removed && audit) {
      yield* sql`DELETE FROM spec_blocks WHERE thread_id=${threadId} AND block_id=${removed.blockId}`;
      yield* sql`INSERT INTO spec_changes VALUES(${threadId},${removed.blockId},${removed.blockVersion + 1},${yield* encodeJson(audit)},'null')`;
    }
    if (!block || !audit) continue;
    if (block.blockVersion === 1) {
      const [retired] =
        yield* sql`SELECT 1 FROM spec_changes WHERE thread_id=${threadId} AND block_id=${block.blockId} LIMIT 1`;
      if (retired)
        return yield* new WorkbenchRpcError({
          code: "revision_conflict",
          message: "This block ID was retired.",
        });
    }
    const data = yield* encodeJson(block);
    yield* sql`INSERT INTO spec_blocks VALUES(${threadId},${block.blockId},${block.blockVersion},${data}) ON CONFLICT(thread_id,block_id) DO UPDATE SET version=excluded.version,data=excluded.data`;
    yield* sql`INSERT INTO spec_changes VALUES(${threadId},${block.blockId},${block.blockVersion},${yield* encodeJson(audit)},${data})`;
  }
  const proposal = change.proposal ?? edit?.proposal;
  if (proposal)
    yield* sql`INSERT INTO spec_proposals VALUES(${threadId},${proposal.proposalId},${proposal.status},${yield* encodeJson(proposal)})
 ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data`;
  if (change.waveActions && change.wave) {
    yield* sql`DELETE FROM actions WHERE thread_id=${threadId} AND json_extract(data,'$.waveId')=${change.wave.id}`;
    for (const action of change.waveActions)
      yield* sql`INSERT INTO actions VALUES(${threadId},${action.actionId},${yield* encodeJson(action)})`;
  }
  if (change.removeAction)
    yield* sql`DELETE FROM actions WHERE id=${change.removeAction} AND thread_id=${threadId}`;
  if (change.action)
    yield* sql`INSERT INTO actions VALUES(${threadId},${change.action.actionId},${yield* encodeJson(change.action)})`;
  const wave = change.wave;
  if (wave) {
    const context = change.context ?? state.context;
    if (!context || wave.revision !== (state.wave?.revision ?? 0) + 1)
      return yield* new WorkbenchRpcError({
        code: "revision_conflict",
        message: "Wave revision changed.",
      });
    yield* sql`INSERT INTO waves VALUES(${threadId},${wave.id},${wave.revision},${wave.status},${yield* encodeJson(wave)},${yield* encodeJson(context)})
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,revision=excluded.revision,data=excluded.data,context=excluded.context`;
  }
  for (const a of change.attempts ?? []) {
    yield* sql`INSERT INTO attempts VALUES(${a.waveId},${a.id},${a.slotId},${a.generation},${a.childThreadId ?? null},${a.status},${yield* encodeJson(a)})
    ON CONFLICT(id) DO UPDATE SET status=excluded.status,data=excluded.data`;
    const kind =
      a.status === "queued" || a.status === "running" || a.status === "waiting"
        ? "dispatch"
        : "cleanup";
    yield* sql`INSERT INTO effects VALUES(${a.id},${kind},${a.generation}) ON CONFLICT(attempt_id) DO UPDATE SET kind=excluded.kind`;
  }
  if (change.artifact) {
    const { id, kind, body } = change.artifact;
    yield* sql`INSERT INTO artifacts VALUES(${threadId},${id},${kind},${body})`;
  }
  const delta: Delta = {
    type: "delta",
    threadId,
    seq,
    ...(edit || seq === 1 ? { spec } : {}),
    ...(wave ? { wave: waveSummary(wave) } : {}),
    ...(change.attempts ? { attempts: change.attempts.map(attemptSummary) } : {}),
    ...(change.waveActions || change.removeAction || change.action || proposal
      ? yield* pending(sql, threadId)
      : {}),
  };
  const data = yield* encodeJson({
    waveId: wave?.id,
    revision: wave?.revision,
    blockIds: change.edits?.flatMap((e) => e.change?.changedBlockIds ?? []),
    action: change.action?.actionId,
    actions: change.waveActions?.map((a) => a.actionId),
    resolved: change.removeAction,
    attempts: change.attempts?.map((a) => [a.id, a.status]),
  });
  const [event] = yield* sql<{ seq: number }>`INSERT INTO events(thread_id,thread_seq,data)
    VALUES(${threadId},${seq},${data}) RETURNING seq`;
  const [entry] = yield* entries(sql, threadId);
  const notice: Notice = { delta, index: { type: "index_delta", entry: entry!, seq: event!.seq } };
  const result: WorkbenchMutationResult = {
    seq,
    specRevision: spec.specRevision,
    ...(edit?.block ? { block: edit.block } : {}),
    ...(proposal ? { proposal } : {}),
    ...(wave ? { wave: waveSummary(wave) } : {}),
    ...(change.markdown === undefined ? {} : { markdown: change.markdown }),
  };
  return { result, notice };
});

function invalidateBuild(
  state: State,
  changed: ReadonlySet<string>,
  global: boolean,
): Transition | null {
  const wave = state.wave!;
  const plan = state.context?.build;
  if (!global && !wave.input.reads.some((id) => changed.has(id))) return null;
  if (wave.arena && state.context?.arena) {
    if (state.context.arena.publishIntent)
      throw new WorkbenchRpcError({ code: "invalid_state", message: "Publication in progress." });
    if (wave.arena.publishedId || wave.status === "succeeded") return null;
    const participants = wave.arena.participants.map((p) =>
      p.gate.status === "approval" || p.gate.status === "running"
        ? {
            ...p,
            gate: {
              ...p.gate,
              status: (p.gate.status === "running" ? "unknown" : "pending") as
                | "unknown"
                | "pending",
            },
          }
        : p,
    );
    return {
      wave: {
        ...wave,
        arena: { ...wave.arena, participants },
        revision: wave.revision + 1,
        updatedAt: state.at,
        status: "waiting",
        waitReasons: [
          "input_changed",
          ...(wave.arena.cleanupPending?.length ? ["cleanup_pending" as const] : []),
        ],
      },
      waveActions: [],
      attempts: state.attempts
        .filter((a) => a.stage !== "dispose" && ["running", "queued", "waiting"].includes(a.status))
        .map((a) => ({ ...a, status: "stale", completedAt: state.at })),
    };
  }
  if (!plan || !wave.build) return null;
  if (plan.publishIntent)
    throw new WorkbenchRpcError({
      code: "invalid_state",
      message: "Publication in progress. Retry the edit after the checkout settles.",
    });
  const affected = new Set<string>(plan.staleSlices);
  for (const slice of plan.slices) {
    if (global || changed.has(slice.id) || slice.dependsOn.some((d) => affected.has(d)))
      affected.add(slice.id);
  }
  const attempts = state.attempts
    .filter((a) => a.stage !== "slice" || affected.has(a.slotId))
    .map((a) => ({ ...a, status: "stale" as const, completedAt: state.at }));
  const live = state.attempts.some(
    (a) =>
      a.stage === "slice" &&
      !affected.has(a.slotId) &&
      (a.status === "running" || a.status === "queued"),
  );
  const { candidateId: _candidate, audit: _audit, conflict: _conflict, ...build } = wave.build;
  const { approval: _approval, composition: _composition, ...rest } = plan;
  const remove = state.actions.find((a) => a.waveId === wave.id);
  return {
    wave: {
      ...wave,
      revision: wave.revision + 1,
      updatedAt: state.at,
      status: live ? "running" : "waiting",
      waitReasons: ["input_changed"],
      build: { ...build, gate: { command: build.gate.command, status: "pending" } },
    },
    attempts,
    context: { ...state.context!, build: { ...rest, staleSlices: [...affected] } },
    ...(remove ? { removeAction: remove.actionId } : {}),
  };
}
const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const scope = yield* Effect.scope;
  const changes = yield* PubSub.unbounded<Notice>();
  const directory = path.join(stateDir, "workbench");
  const filename = path.join(directory, "workbench.sqlite");
  let exists = yield* fs.exists(filename);
  const open = yield* Effect.cached(
    Effect.gen(function* () {
      yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      if ((yield* fs.lstat(directory)).type !== "Directory")
        return yield* new WorkbenchRpcError({
          code: "forbidden",
          message: "Unsafe workbench storage.",
        });
      for (const suffix of ["", "-wal", "-shm"]) {
        const info = yield* fs.lstat(filename + suffix).pipe(
          Effect.catchIf(
            (e) => e.reason._tag === "NotFound",
            () => Effect.undefined,
          ),
        );
        if (info && (info.type !== "File" || Option.getOrElse(info.nlink, () => 1n) !== 1n))
          return yield* new WorkbenchRpcError({
            code: "forbidden",
            message: "Unsafe database file.",
          });
      }
      const ctx = yield* Layer.buildWithScope(NodeSqliteClient.layer({ filename }), scope);
      const sql = Context.get(ctx, SqlClient.SqlClient);
      yield* migrate(sql);
      exists = true;
      return sql;
    }),
  );
  const get = Effect.fn("WorkbenchStore.get")(function* (
    threadId: ThreadId,
  ): Effect.fn.Return<WorkbenchGetResult, unknown> {
    if (!exists)
      return { threadId, seq: 0, spec: null, attempts: [], waves: [], proposals: [], actions: [] };
    const sql = yield* open;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const stored = yield* specFor(sql, threadId);
        const waves =
          yield* sql<Row>`SELECT data FROM waves WHERE thread_id=${threadId} ORDER BY rowid`;
        const attempts =
          yield* sql<Row>`SELECT a.data FROM attempts a JOIN waves w ON w.id=a.wave_id WHERE w.thread_id=${threadId} ORDER BY a.rowid`;
        return {
          threadId,
          seq: stored?.seq ?? 0,
          spec: stored?.spec ?? null,
          ...(yield* pending(sql, threadId)),
          waves: waves.map((w) => waveSummary(decodeWave(w.data))),
          attempts: attempts.map((a) => attemptSummary(decodeAttempt(a.data))),
        };
      }),
    );
  }, Effect.mapError(failure));
  const receipt = Effect.fn("WorkbenchStore.receipt")(function* (request: WorkbenchRequest) {
    return exists ? yield* receiptFor(yield* open, request) : null;
  }, Effect.mapError(failure));
  const transact = Effect.fn("WorkbenchStore.transact")(
    function* (resource: Resource, reduce: (state: State) => Transition | null) {
      const sql = yield* open;
      const request = resource.request;
      const transaction = yield* sql.withTransaction(
        Effect.gen(function* () {
          const prior = request ? yield* receiptFor(sql, request) : null;
          if (prior) return { result: prior, notices: [] };
          const { state, seq } = yield* load(
            sql,
            resource,
            DateTime.formatIso(yield* DateTime.now),
          );
          const change = yield* Effect.try({ try: () => reduce(state), catch: failure });
          if (!change) return null;
          const outcome = yield* commit(sql, state, change, seq + 1);
          const notices = [outcome.notice];
          const semantic =
            change.edits?.filter(
              (edit) => edit.change && edit.change.toRevision !== edit.change.fromRevision,
            ) ?? [];
          if (semantic.length) {
            const changed = new Set(semantic.flatMap((e) => e.change!.changedBlockIds));
            const global = semantic.some((e) =>
              [e.block, e.removed, ...state.spec.blocks.filter((b) => changed.has(b.blockId))].some(
                (b) => b?.kind === "goal" || b?.kind === "decision",
              ),
            );
            const builds = yield* sql<{
              id: string;
            }>`SELECT id FROM waves WHERE thread_id=${resource.threadId} AND status IN ('running','waiting','queued') AND json_extract(data,'$.kind') IN ('build','arena')`;
            for (const { id } of builds) {
              const current = yield* load(
                sql,
                { threadId: resource.threadId, projectId: resource.projectId, waveId: id },
                state.at,
              );
              const invalidated = yield* Effect.try({
                try: () => invalidateBuild(current.state, changed, global),
                catch: failure,
              });
              if (invalidated)
                notices.push(
                  (yield* commit(sql, current.state, invalidated, current.seq + 1)).notice,
                );
            }
          }
          if (request)
            yield* sql`INSERT INTO receipts VALUES(${resource.threadId},${request.requestId},${request.requestDigest},${yield* encodeJson(outcome.result)})`;
          return { result: outcome.result, notices };
        }),
      );
      for (const notice of transaction?.notices ?? []) yield* PubSub.publish(changes, notice);
      return transaction?.result ?? null;
    },
    Effect.uninterruptible,
    Effect.mapError(failure),
  );
  const index = Effect.gen(function* () {
    if (!exists) return { type: "index" as const, seq: 0, entries: [] };
    const sql = yield* open;
    return yield* sql.withTransaction(
      Effect.gen(function* () {
        const [row] = yield* sql<{ seq: number }>`SELECT COALESCE(MAX(seq),0) AS seq FROM events`;
        return { type: "index" as const, seq: row!.seq, entries: yield* entries(sql) };
      }),
    );
  });
  const subscribe = (threadId?: ThreadId): Stream.Stream<WorkbenchFrame, WorkbenchRpcError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const updates = Stream.fromSubscription(yield* PubSub.subscribe(changes));
        const first: WorkbenchFrame = threadId
          ? { type: "snapshot", state: yield* get(threadId) }
          : yield* index;
        return Stream.concat(
          Stream.succeed(first),
          updates.pipe(
            Stream.filter((n) => !threadId || n.delta.threadId === threadId),
            Stream.map((n): WorkbenchFrame => (threadId ? n.delta : n.index)),
          ),
        );
      }),
    ).pipe(Stream.mapError(failure));
  const arenas = Effect.fn("WorkbenchStore.arenas")(function* (threadId: ThreadId | undefined) {
    if (!exists) return [];
    const sql = yield* open;
    return yield* sql<{ threadId: ThreadId; waveId: string; projectId: ProjectId }>`
      SELECT w.thread_id AS threadId, w.id AS waveId, s.project_id AS projectId
      FROM waves w JOIN specs s ON s.thread_id=w.thread_id WHERE json_extract(w.data,'$.kind')='arena'
      AND json_extract(w.context,'$.arena.released') IS NOT 1
      ${threadId ? sql`AND w.thread_id=${threadId}` : sql``}`;
  }, Effect.mapError(failure));
  const listEffects = Effect.fn("WorkbenchStore.effects")(function* (waveId: string | undefined) {
    if (!exists) return [];
    const sql = yield* open;
    return yield* sql<WorkbenchEffect>`SELECT w.thread_id AS threadId,w.id AS waveId,a.id AS attemptId,e.generation,e.kind
 FROM effects e JOIN attempts a ON e.attempt_id=a.id JOIN waves w ON w.id=a.wave_id
 WHERE e.generation=a.generation AND (e.kind='cleanup' OR
    ((w.status='running' OR json_extract(a.data,'$.stage')='dispose') AND a.status IN ('queued','running','waiting')
    AND NOT EXISTS (SELECT 1 FROM attempts newer WHERE newer.wave_id=a.wave_id
      AND newer.slot_id=a.slot_id AND newer.generation>a.generation)))
 ${waveId ? sql`AND w.id=${waveId}` : sql``}`;
  }, Effect.mapError(failure));
  const work = Effect.fn("WorkbenchStore.work")(function* (job: WorkbenchEffect) {
    const sql = yield* open;
    const [row] = yield* sql<{
      project_id: ProjectId;
      attempt: string;
      wave: string;
      context: string;
    }>`
 SELECT s.project_id,a.data AS attempt,w.data AS wave,w.context FROM effects e JOIN attempts a ON a.id=e.attempt_id
 JOIN waves w ON w.id=a.wave_id JOIN specs s ON w.thread_id=s.thread_id WHERE e.attempt_id=${job.attemptId}
 AND e.kind=${job.kind} AND a.generation=${job.generation} AND e.generation=a.generation AND w.id=${job.waveId} AND w.thread_id=${job.threadId}`;
    return row
      ? {
          projectId: row.project_id,
          attempt: decodeAttempt(row.attempt),
          wave: decodeWave(row.wave),
          context: decodeContext(row.context),
        }
      : null;
  }, Effect.mapError(failure));
  const attemptsFor = Effect.fn("WorkbenchStore.attemptsFor")(function* (waveId: string) {
    const sql = yield* open;
    const rows = yield* sql<Row>`SELECT data FROM attempts WHERE wave_id=${waveId} ORDER BY rowid`;
    return rows.map((row) => decodeAttempt(row.data));
  }, Effect.mapError(failure));
  const grant = Effect.fn("WorkbenchStore.grant")(function* (child: ThreadId) {
    if (!exists) return null;
    const sql = yield* open;
    const [row] = yield* sql<{
      context: string;
      wave: string;
      startedAt: string | null;
      attempt: string;
    }>`SELECT w.context,w.data AS wave,a.data AS attempt,json_extract(a.data,'$.startedAt') AS startedAt
 FROM attempts a JOIN waves w ON w.id=a.wave_id
 JOIN effects e ON e.attempt_id=a.id AND e.generation=a.generation AND e.kind='dispatch'
 WHERE a.child_thread_id=${child} AND a.status='running' AND w.status IN ('running','waiting')
 AND NOT EXISTS (SELECT 1 FROM attempts newer WHERE newer.wave_id=a.wave_id
   AND newer.slot_id=a.slot_id AND newer.generation>a.generation)`;
    if (!row) return null;
    const wave = decodeWave(row.wave);
    if (
      row.startedAt &&
      Date.parse(row.startedAt) + wave.budget.timeoutMs <=
        DateTime.toEpochMillis(yield* DateTime.now)
    )
      return null;
    return { context: decodeContext(row.context), wave, attempt: decodeAttempt(row.attempt) };
  }, Effect.mapError(failure));
  const retire = Effect.fn("WorkbenchStore.retire")(function* (job: WorkbenchEffect) {
    const sql = yield* open;
    yield* sql`DELETE FROM effects WHERE attempt_id=${job.attemptId} AND kind=${job.kind} AND generation=${job.generation}`;
  }, Effect.mapError(failure));
  const artifact = Effect.fn("WorkbenchStore.artifact")(function* (threadId: ThreadId, id: string) {
    if (!exists) return null;
    const sql = yield* open;
    const [row] = yield* sql<{
      body: string;
      kind: WorkbenchArtifactKind;
    }>`SELECT body,kind FROM artifacts WHERE thread_id=${threadId} AND id=${id}`;
    return row ?? null;
  }, Effect.mapError(failure));
  const readArtifact = Effect.fn("WorkbenchStore.readArtifact")(function* (
    input: WorkbenchReadArtifactInput,
  ) {
    const row = yield* artifact(input.threadId, input.artifactId);
    if (!row || input.kind !== row.kind)
      return yield* new WorkbenchRpcError({ code: "not_found", message: "Artifact not found." });
    const bytes = new TextEncoder().encode(row.body);
    const offset = Math.min(input.byteOffset ?? 0, bytes.length);
    const limit = Math.min(input.byteLimit ?? 65536, 262144);
    const buffer = bytes.subarray(offset, offset + limit + 1);
    const page = utf8Page(buffer, buffer.length, limit, offset, bytes.length);
    if (!page)
      return yield* new WorkbenchRpcError({
        code: "invalid_request",
        message: "Invalid UTF-8 page.",
      });
    return { artifactId: input.artifactId, kind: row.kind, ...page };
  });
  return {
    get,
    receipt,
    transact,
    subscribe,
    effects: (waveId?: string) => listEffects(waveId),
    work,
    attemptsFor,
    arenas,
    retire,
    grant,
    artifact,
    readArtifact,
  };
});
export class WorkbenchStore extends Context.Service<WorkbenchStore, Effect.Success<typeof make>>()(
  "t3/workbench/WorkbenchStore",
) {}
export const layer = Layer.effect(WorkbenchStore, make);
