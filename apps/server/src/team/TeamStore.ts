import {
  TaskLedger,
  TeamArtifactKind,
  TeamAttemptRecord,
  TeamTimelineEvent,
  type TeamRunHistory,
  type TeamCommandResult,
  TeamDag,
  TeamEvent,
  type TeamGetInput,
  type TeamGetResult,
  TeamNodeState,
  TeamProposal,
  type TeamRunChanges,
  TeamRunSummary,
  TeamSnapshot,
  type TeamStartResult,
  type TeamThreadAnchor,
  type ThreadId,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Struct from "effect/Struct";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import type { SqlError } from "effect/sql/SqlError";

import * as ServerConfig from "../config.ts";
import { TeamContext, terminal } from "./TeamRecovery.ts";
import { completedAttempts, nodesOf, type Attempt } from "./TeamDispatcher.ts";
import * as TeamMigrations from "./TeamMigrations.ts";

export class TeamRevisionConflict extends Schema.TaggedError<TeamRevisionConflict>()(
  "TeamRevisionConflict",
  { expectedRevision: Schema.Number, currentRevision: Schema.Number },
) {
  override get message() {
    return `Expected team revision ${this.expectedRevision}, found ${this.currentRevision}.`;
  }
}

export class TeamStoreError extends Schema.TaggedError<TeamStoreError>()("TeamStoreError", {
  reason: Schema.Literals([
    "not_found",
    "already_active",
    "invalid_state",
    "invalid_request",
    "request_reused",
    "unsafe_path",
  ]),
}) {
  override get message() {
    return `Team operation failed (${this.reason}).`;
  }
}

export interface TeamEffect {
  readonly effectId: string;
  readonly kind: string;
  readonly payload: Schema.Json;
}
export type TimelineEntry = Omit<TeamTimelineEvent, "seq">;
type Request = { readonly requestId: string } | { readonly clientRequestId: string };
type RunRef = { readonly threadId: ThreadId; readonly teamId: string };
type ArtifactRef = { readonly teamId: string; readonly artifactId: string };
export type StoreResult<A> = Effect.Effect<
  A,
  SqlError | Schema.SchemaError | TeamStoreError | TeamRevisionConflict
>;

export class TeamStore extends Context.Service<
  TeamStore,
  {
    readonly receipt: (threadId: ThreadId, key: string) => StoreResult<TeamEvent | null>;
    readonly activeTeamId: (threadId: ThreadId) => StoreResult<string | null>;
    readonly readContext: (teamId: string) => StoreResult<TeamContext | null>;
    readonly recoverable: StoreResult<readonly { threadId: ThreadId; teamId: string }[]>;
    readonly createRun: (
      input: Request & {
        readonly snapshot: TeamSnapshot;
        readonly runtime?: TeamContext;
        readonly proposalId?: string;
        readonly effects?: readonly TeamEffect[];
      },
    ) => StoreResult<TeamStartResult>;
    readonly createProposal: (
      input: Request & { readonly proposal: TeamProposal },
    ) => StoreResult<TeamProposal>;
    readonly closeProposal: (
      input: Request & {
        readonly threadId: ThreadId;
        readonly proposalId: string;
        readonly status: "declined" | "cancelled";
      },
    ) => StoreResult<TeamProposal>;
    readonly commit: (
      input: Request &
        RunRef & {
          readonly expectedRevision: number;
          readonly changes: TeamRunChanges;
          readonly runtime?: TeamContext;
          readonly expectedSeq?: number;
          readonly attempts?: readonly Attempt[];
          readonly timeline?: readonly TimelineEntry[];
          readonly completeEffectId?: string;
          readonly effects?: readonly TeamEffect[];
        },
    ) => StoreResult<TeamCommandResult>;
    readonly appendAttemptHistory: (teamId: string, record: Attempt) => StoreResult<boolean>;
    readonly appendTimelineEvent: (teamId: string, event: TimelineEntry) => StoreResult<void>;
    readonly getRunHistory: (teamId: string, threadId?: ThreadId) => StoreResult<TeamRunHistory>;
    readonly readRunDetail: (input: RunRef) => StoreResult<TeamSnapshot | null>;
    readonly getThreadState: (
      input: TeamGetInput,
    ) => StoreResult<TeamGetResult & { readonly seq: number }>;
    readonly listThreadAnchors: () => StoreResult<readonly TeamThreadAnchor[]>;
    readonly listEventsAfterSeq: (input: {
      readonly threadId: ThreadId;
      readonly teamId?: string;
      readonly afterSeq: number;
      readonly limit?: number;
    }) => StoreResult<readonly TeamEvent[]>;
    readonly listPendingEffects: (teamId: string) => StoreResult<readonly TeamEffect[]>;
    readonly completeEffect: (input: {
      readonly teamId: string;
      readonly effectId: string;
    }) => StoreResult<void>;
    readonly registerArtifact: (
      input: ArtifactRef & { readonly kind: TeamArtifactKind },
    ) => StoreResult<void>;
    readonly artifactKind: (input: ArtifactRef) => StoreResult<TeamArtifactKind | null>;
  }
>()("t3/team/TeamStore") {}

const jsonCodec = <S extends Schema.Top>(schema: S) => {
  const json = Schema.fromJsonString(schema);
  return { encode: Schema.encodeEffect(json), decode: Schema.decodeEffect(json) };
};
const runtimeJson = jsonCodec(TeamContext);
const snapshotJson = jsonCodec(TeamSnapshot);
const proposalJson = jsonCodec(TeamProposal);
const eventJson = jsonCodec(TeamEvent);
const summaryJson = jsonCodec(TeamRunSummary);
const attemptJson = jsonCodec(TeamAttemptRecord.mapFields(Struct.omit(["attemptSeq"])));
const timelineJson = jsonCodec(TeamTimelineEvent.mapFields(Struct.omit(["seq"])));
const nodeJson = jsonCodec(TeamNodeState);
const ledgerJson = jsonCodec(TaskLedger);
const dagJson = jsonCodec(TeamDag);
const payloadJson = jsonCodec(Schema.Json);
const decodeArtifactKind = Schema.decodeUnknownEffect(TeamArtifactKind);

const requestKey = (input: Request) =>
  ("requestId" in input ? input.requestId : input.clientRequestId).trim();
const pageLimit = (limit: number | undefined) => Math.min(500, Math.max(1, limit ?? 100));

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  yield* TeamMigrations.migrate();

  const lastSeq = Effect.fn("TeamStore.lastSeq")(function* (threadId: ThreadId) {
    const [row] = yield* sql<{
      seq: number | null;
    }>`SELECT MAX(seq) AS seq FROM team_events WHERE thread_id = ${threadId}`;
    return row?.seq ?? 0;
  });

  const receipt = Effect.fn("TeamStore.receipt")(function* (threadId: ThreadId, key: string) {
    if (!key) return yield* new TeamStoreError({ reason: "invalid_request" });
    const [row] = yield* sql<{ event_json: string }>`SELECT event_json FROM team_events
      WHERE thread_id = ${threadId} AND request_id = ${key}`;
    return row ? yield* eventJson.decode(row.event_json) : null;
  });

  const appendEvent = Effect.fn("TeamStore.appendEvent")(function* (
    event: TeamEvent,
    key: string | null,
  ) {
    const teamId =
      event.type === "started"
        ? event.snapshot.teamId
        : event.type === "changed"
          ? event.teamId
          : (event.proposal.teamId ?? null);
    const encoded = yield* eventJson.encode(event);
    yield* sql`INSERT INTO team_events(thread_id, seq, team_id, request_id, event_json)
      VALUES (${event.parentThreadId}, ${event.seq}, ${teamId}, ${key}, ${encoded})`;
  });

  const readRunDetail: TeamStore["Service"]["readRunDetail"] = Effect.fn("TeamStore.readRunDetail")(
    function* ({ threadId, teamId }) {
      const [row] = yield* sql<{ snapshot_json: string }>`SELECT snapshot_json FROM team_runs
        WHERE thread_id = ${threadId} AND team_id = ${teamId}`;
      return row ? yield* snapshotJson.decode(row.snapshot_json) : null;
    },
  );

  const appendAttemptHistory = Effect.fn("TeamStore.appendAttemptHistory")(function* (
    teamId: string,
    record: Attempt,
  ) {
    const json = yield* attemptJson.encode(record);
    const rows =
      yield* sql`INSERT INTO team_attempt_history(team_id, attempt_seq, node_id, attempt, record_json)
      SELECT ${teamId}, COALESCE(MAX(attempt_seq), 0) + 1, ${record.nodeId}, ${record.attempt}, ${json}
      FROM team_attempt_history WHERE team_id = ${teamId}
      ON CONFLICT(team_id, node_id, attempt) DO NOTHING RETURNING attempt_seq`;
    if (rows.length > 0) return true;
    if (record.status === "succeeded") {
      const [existingRow] = yield* sql<{ record_json: string }>`
        SELECT record_json FROM team_attempt_history
        WHERE team_id = ${teamId} AND node_id = ${record.nodeId} AND attempt = ${record.attempt}`;
      if (existingRow) {
        const existing = yield* attemptJson.decode(existingRow.record_json);
        if (existing.status === "blocked" && existing.reason === "merge_conflict") {
          const closed: Attempt = {
            ...record,
            startedAt: existing.startedAt ?? record.startedAt,
            ...(existing.diffStats ? { diffStats: existing.diffStats } : {}),
          };
          yield* sql`UPDATE team_attempt_history SET record_json = ${yield* attemptJson.encode(closed)}
            WHERE team_id = ${teamId} AND node_id = ${record.nodeId} AND attempt = ${record.attempt}`;
        }
      }
    }
    return false;
  });

  const appendTimelineEvent = Effect.fn("TeamStore.appendTimelineEvent")(function* (
    teamId: string,
    event: TimelineEntry,
  ) {
    const json = yield* timelineJson.encode(event);
    yield* sql`INSERT INTO team_timeline_events(team_id, seq, event_json)
      SELECT ${teamId}, COALESCE(MAX(seq), 0) + 1, ${json}
      FROM team_timeline_events WHERE team_id = ${teamId}`;
  });

  const getRunHistory: TeamStore["Service"]["getRunHistory"] = Effect.fn("TeamStore.getRunHistory")(
    function* (teamId, threadId) {
      const [run] = yield* sql<{ thread_id: ThreadId }>`SELECT thread_id FROM team_runs
        WHERE team_id = ${teamId} ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}`;
      if (!run) return yield* new TeamStoreError({ reason: "not_found" });
      const attempts = yield* sql<{ attempt_seq: number; record_json: string }>`
        SELECT attempt_seq, record_json FROM team_attempt_history WHERE team_id = ${teamId} ORDER BY attempt_seq`;
      const events = yield* sql<{ seq: number; event_json: string }>`
        SELECT seq, event_json FROM team_timeline_events WHERE team_id = ${teamId} ORDER BY seq`;
      return {
        teamId,
        parentThreadId: run.thread_id,
        attempts: yield* Effect.forEach(attempts, (row) =>
          Effect.map(attemptJson.decode(row.record_json), (record) => ({
            ...record,
            attemptSeq: row.attempt_seq,
          })),
        ),
        events: yield* Effect.forEach(events, (row) =>
          Effect.map(timelineJson.decode(row.event_json), (event) => ({ ...event, seq: row.seq })),
        ),
      };
    },
    sql.withTransaction,
  );

  const saveRun = Effect.fn("TeamStore.saveRun")(function* (
    run: TeamSnapshot,
    changes: TeamRunChanges | null,
    effects: readonly TeamEffect[] = [],
  ) {
    const snapshot = yield* snapshotJson.encode(run);
    const summary = yield* summaryJson.encode({ ...run, goal: run.ledger.goal });
    if (changes === null) {
      yield* sql`INSERT INTO team_runs
        (team_id, thread_id, status, req_version, revision, seq, created_at, after_turn_item_id, anchor_run_id, summary_json, snapshot_json)
        VALUES (${run.teamId}, ${run.parentThreadId}, ${run.status}, ${run.reqVersion}, ${run.revision},
          ${run.seq}, ${run.createdAt}, ${run.afterTurnItemId}, ${run.anchorRunId}, ${summary}, ${snapshot})`;
    } else {
      yield* sql`UPDATE team_runs SET status = ${run.status}, req_version = ${run.reqVersion},
        revision = ${run.revision}, seq = ${run.seq}, summary_json = ${summary}, snapshot_json = ${snapshot}
        WHERE team_id = ${run.teamId}`;
    }

    if (!changes || changes.ledger || changes.dag) {
      const ledger = yield* ledgerJson.encode(run.ledger);
      const dag = yield* dagJson.encode(run.dag);
      yield* sql`INSERT INTO team_revisions(team_id, revision, req_version, ledger_json, dag_json)
        VALUES (${run.teamId}, ${run.revision}, ${run.reqVersion}, ${ledger}, ${dag})`;
    }
    for (const [nodeId, state] of Object.entries(
      changes ? (changes.nodeStates ?? {}) : run.nodeStates,
    )) {
      if (!state || state.attempt === 0 || state.status === "pending") continue;
      const json = yield* nodeJson.encode(state);
      yield* sql`INSERT INTO team_attempts(team_id, node_id, attempt, state_json)
        VALUES (${run.teamId}, ${nodeId}, ${state.attempt}, ${json})
        ON CONFLICT(team_id, node_id, attempt) DO UPDATE SET state_json = excluded.state_json`;
    }
    for (const effect of effects) {
      const payload = yield* payloadJson.encode(effect.payload);
      yield* sql`INSERT INTO team_effects(team_id, effect_id, seq, kind, payload_json)
        VALUES (${run.teamId}, ${effect.effectId}, ${run.seq}, ${effect.kind}, ${payload})
        ON CONFLICT(team_id, effect_id) DO NOTHING`;
    }
  });

  const saveProposal = Effect.fn("TeamStore.saveProposal")(function* (
    proposal: TeamProposal,
    key: string | null,
  ) {
    const { parentThreadId, proposalId, status } = proposal;
    const json = yield* proposalJson.encode(proposal);
    if (status === "pending") {
      yield* sql`INSERT INTO team_proposals
        (proposal_id, thread_id, status, created_at, after_turn_item_id, anchor_run_id, proposal_json)
        VALUES (${proposalId}, ${parentThreadId}, ${status}, ${proposal.createdAt},
          ${proposal.afterTurnItemId}, ${proposal.anchorRunId}, ${json})`;
    } else {
      yield* sql`UPDATE team_proposals SET status = ${status}, team_id = ${proposal.teamId ?? null}, proposal_json = ${json}
        WHERE proposal_id = ${proposalId} AND thread_id = ${parentThreadId}`;
    }
    const seq = (yield* lastSeq(parentThreadId)) + 1;
    yield* appendEvent({ type: "proposal", parentThreadId, seq, proposal }, key);
    return proposal;
  });

  const pendingProposal = Effect.fn("TeamStore.pendingProposal")(function* (
    threadId: ThreadId,
    proposalId: string,
  ) {
    const [row] = yield* sql<{ proposal_json: string }>`SELECT proposal_json FROM team_proposals
      WHERE thread_id = ${threadId} AND proposal_id = ${proposalId} AND status = 'pending'`;
    if (!row) return yield* new TeamStoreError({ reason: "not_found" });
    return yield* proposalJson.decode(row.proposal_json);
  });

  const createProposal: TeamStore["Service"]["createProposal"] = Effect.fn(
    "TeamStore.createProposal",
  )(function* (input) {
    const { proposal } = input;
    const key = requestKey(input);
    const prior = yield* receipt(proposal.parentThreadId, key);
    if (prior) {
      if (prior.type === "proposal" && prior.proposal.status === "pending") return prior.proposal;
      return yield* new TeamStoreError({ reason: "request_reused" });
    }
    if (proposal.status !== "pending" || proposal.teamId !== undefined)
      return yield* new TeamStoreError({ reason: "invalid_state" });
    return yield* saveProposal(proposal, key);
  }, sql.withTransaction);

  const closeProposal: TeamStore["Service"]["closeProposal"] = Effect.fn("TeamStore.closeProposal")(
    function* (input) {
      const { threadId, proposalId, status } = input;
      const key = requestKey(input);
      const prior = yield* receipt(threadId, key);
      if (prior) {
        if (
          prior.type === "proposal" &&
          prior.proposal.proposalId === proposalId &&
          prior.proposal.status === status
        )
          return prior.proposal;
        return yield* new TeamStoreError({ reason: "request_reused" });
      }
      const proposal = yield* pendingProposal(threadId, proposalId);
      return yield* saveProposal({ ...proposal, status }, key);
    },
    sql.withTransaction,
  );

  const createRun: TeamStore["Service"]["createRun"] = Effect.fn("TeamStore.createRun")(function* (
    input,
  ) {
    const { snapshot, proposalId } = input;
    const { parentThreadId, teamId } = snapshot;
    const key = requestKey(input);
    const prior = yield* receipt(parentThreadId, key);
    if (prior) {
      if (prior.type !== "started") return yield* new TeamStoreError({ reason: "request_reused" });
      return { teamId: prior.snapshot.teamId, revision: prior.snapshot.revision, seq: prior.seq };
    }
    if (snapshot.ledger.reqVersion !== 1 || snapshot.reqVersion !== 1 || terminal(snapshot.status))
      return yield* new TeamStoreError({ reason: "invalid_state" });
    const active = yield* sql`SELECT 1 FROM team_runs WHERE thread_id = ${parentThreadId}
        AND status NOT IN ('completed', 'cancelled', 'failed')`;
    if (active.length) return yield* new TeamStoreError({ reason: "already_active" });
    const proposal =
      proposalId === undefined ? null : yield* pendingProposal(parentThreadId, proposalId);
    const seq = (yield* lastSeq(parentThreadId)) + (proposal ? 2 : 1);
    const run = { ...snapshot, revision: 1, seq };
    yield* saveRun(run, null, input.effects);
    yield* appendTimelineEvent(teamId, {
      at: run.createdAt,
      kind: "run_started",
      nodeId: null,
      reqVersion: run.reqVersion,
      summary: run.ledger.goal,
    });
    if (input.runtime)
      yield* sql`UPDATE team_runs SET runtime_json=${yield* runtimeJson.encode(input.runtime)} WHERE team_id=${teamId}`;
    if (proposal) yield* saveProposal({ ...proposal, teamId, status: "accepted" }, null);
    yield* appendEvent({ type: "started", parentThreadId, snapshot: run, seq }, key);
    return { teamId, revision: run.revision, seq };
  }, sql.withTransaction);

  const commit: TeamStore["Service"]["commit"] = Effect.fn("TeamStore.commit")(function* (input) {
    const { threadId, teamId, changes, expectedRevision } = input;
    const key = requestKey(input);
    // A lost reply is retried with the revision from *before* the original commit.
    const prior = yield* receipt(threadId, key);
    if (prior) {
      if (prior.type !== "changed" || prior.teamId !== teamId)
        return yield* new TeamStoreError({ reason: "request_reused" });
      return { revision: prior.revision, seq: prior.seq, status: prior.status };
    }
    const current = yield* readRunDetail(input);
    if (!current) return yield* new TeamStoreError({ reason: "not_found" });
    if (current.revision !== expectedRevision)
      return yield* new TeamRevisionConflict({
        expectedRevision,
        currentRevision: current.revision,
      });
    if (input.expectedSeq !== undefined && current.seq !== input.expectedSeq)
      return yield* new TeamStoreError({ reason: "invalid_state" });
    const reqVersion = changes.ledger?.reqVersion ?? current.reqVersion;
    if (
      terminal(current.status) ||
      reqVersion < current.reqVersion ||
      reqVersion > current.reqVersion + 1
    )
      return yield* new TeamStoreError({ reason: "invalid_state" });
    const editsPlan =
      changes.ledger !== undefined || changes.dag !== undefined || changes.status !== undefined;
    const revision = current.revision + (editsPlan ? 1 : 0);
    const seq = (yield* lastSeq(threadId)) + 1;
    const states = new Map(Object.entries(current.nodeStates));
    for (const [id, update] of Object.entries(changes.nodeStates ?? {})) {
      if (update === null) states.delete(id);
      else states.set(id, update);
    }
    const run: TeamSnapshot = {
      ...current,
      ...changes,
      nodeStates: Object.fromEntries(states),
      reqVersion,
      revision,
      seq,
    };
    const at = run.completedAt ?? DateTime.formatIso(yield* DateTime.now);
    const event = (entry: Omit<TimelineEntry, "reqVersion" | "at">) =>
      appendTimelineEvent(teamId, { at, reqVersion, ...entry });
    for (const entry of input.timeline ?? []) yield* appendTimelineEvent(teamId, entry);
    if (reqVersion > current.reqVersion) {
      const amendment = run.ledger.amendments.find((entry) => entry.reqVersion === reqVersion);
      yield* appendTimelineEvent(teamId, {
        at: amendment?.updatedAt ?? at,
        reqVersion,
        kind: "spec_amended",
        nodeId: null,
        summary: amendment?.summary ?? run.ledger.goal,
      });
    }
    if (changes.nodeStates) {
      const gates = new Set(
        nodesOf(current.dag)
          .filter((node) => node.kind === "gate")
          .map((node) => node.id),
      );
      for (const record of input.attempts ?? completedAttempts(current, changes, at)) {
        const inserted = yield* appendAttemptHistory(teamId, record);
        if (inserted && gates.has(record.nodeId)) {
          yield* appendTimelineEvent(teamId, {
            kind: "gate_finished",
            at: record.completedAt,
            nodeId: record.nodeId,
            reqVersion: record.reqVersion,
            summary: record.status,
            meta: { attempt: record.attempt, status: record.status },
          });
        }
      }
      for (const [nodeId, state] of Object.entries(changes.nodeStates)) {
        const prior = current.nodeStates[nodeId];
        if (!state) continue;
        const started = state.status === "running" && state.attempt > (prior?.attempt ?? 0);
        if (started && gates.has(nodeId)) {
          yield* appendTimelineEvent(teamId, {
            kind: "gate_started",
            at: state.startedAt ?? at,
            nodeId,
            reqVersion,
            summary: "Verification started",
            meta: { attempt: state.attempt },
          });
        }
        if (
          prior?.attempt &&
          prior.status !== "pending" &&
          (state.status === "pending" || started)
        ) {
          yield* event({
            kind: "node_rework_triggered",
            nodeId,
            summary: "Node reopened",
            meta: { attempt: prior.attempt, reworkCount: state.reworkCount },
          });
        }
      }
    }
    if (terminal(run.status)) {
      if (run.publishOutcome)
        yield* event({
          kind: "publish_outcome",
          nodeId: null,
          summary: run.publishOutcome,
          meta: { publishOutcome: run.publishOutcome },
        });
      yield* event({
        kind: "run_terminal",
        nodeId: null,
        summary: run.status,
        meta: { status: run.status },
      });
    }
    yield* saveRun(run, changes, input.effects);
    if (input.runtime)
      yield* sql`UPDATE team_runs SET runtime_json=${yield* runtimeJson.encode(input.runtime)} WHERE team_id=${teamId}`;
    if (input.completeEffectId)
      yield* sql`UPDATE team_effects SET completed=1 WHERE team_id=${teamId} AND effect_id=${input.completeEffectId}`;
    yield* appendEvent(
      {
        type: "changed",
        parentThreadId: threadId,
        teamId,
        reqVersion,
        revision,
        seq,
        status: run.status,
        changes,
      },
      key,
    );
    return { revision, seq, status: run.status };
  }, sql.withTransaction);

  const getThreadState: TeamStore["Service"]["getThreadState"] = Effect.fn(
    "TeamStore.getThreadState",
  )(function* ({ threadId, teamId, before, limit }) {
    const filter =
      teamId === undefined
        ? sql`status NOT IN ('completed', 'cancelled', 'failed')`
        : sql`team_id = ${teamId}`;
    const [active] = yield* sql<{ snapshot_json: string }>`SELECT snapshot_json FROM team_runs
        WHERE thread_id = ${threadId} AND ${filter}`;
    const proposals = yield* sql<{ proposal_json: string }>`SELECT proposal_json FROM team_proposals
        WHERE thread_id = ${threadId} ORDER BY created_at DESC, proposal_id`;
    const archived = yield* sql<{ summary_json: string }>`SELECT summary_json FROM team_runs
        WHERE thread_id = ${threadId} AND status IN ('completed', 'cancelled', 'failed')
          ${before === undefined ? sql`` : sql`AND created_at < ${before}`}
        ORDER BY created_at DESC, team_id LIMIT ${pageLimit(limit)}`;
    return {
      seq: yield* lastSeq(threadId),
      ...(active ? { activeRun: yield* snapshotJson.decode(active.snapshot_json) } : {}),
      proposals: yield* Effect.forEach(proposals, (row) => proposalJson.decode(row.proposal_json)),
      archivedRuns: yield* Effect.forEach(archived, (row) => summaryJson.decode(row.summary_json)),
    };
  }, sql.withTransaction);

  const listEventsAfterSeq: TeamStore["Service"]["listEventsAfterSeq"] = Effect.fn(
    "TeamStore.listEventsAfterSeq",
  )(function* ({ threadId, teamId, afterSeq, limit }) {
    const rows = yield* sql<{ event_json: string }>`SELECT event_json FROM team_events
        WHERE thread_id = ${threadId} AND seq > ${afterSeq}
          ${teamId === undefined ? sql`` : sql`AND team_id = ${teamId}`}
        ORDER BY seq LIMIT ${pageLimit(limit)}`;
    return yield* Effect.forEach(rows, (row) => eventJson.decode(row.event_json));
  });

  type ProposalAnchor = TeamThreadAnchor["proposalAnchors"][number];
  type SummaryAnchor = TeamThreadAnchor["summaryAnchors"][number];

  interface ThreadEntry {
    parentThreadId: ThreadId;
    activeTeamId: string | null;
    hasPendingProposal: boolean;
    proposalAnchors: ProposalAnchor[];
    summaryAnchors: SummaryAnchor[];
  }

  const listThreadAnchors = Effect.fn("TeamStore.listThreadAnchors")(function* () {
    const index = new Map<ThreadId, ThreadEntry>();
    const getAnchor = (parentThreadId: ThreadId) => {
      const existing = index.get(parentThreadId);
      if (existing) return existing;
      const entry: ThreadEntry = {
        parentThreadId,
        activeTeamId: null,
        hasPendingProposal: false,
        proposalAnchors: [],
        summaryAnchors: [],
      };
      index.set(parentThreadId, entry);
      return entry;
    };

    const runs = yield* sql<SummaryAnchor & { threadId: ThreadId }>`SELECT thread_id AS threadId,
      team_id AS teamId, status, created_at AS createdAt, after_turn_item_id AS afterTurnItemId,
      anchor_run_id AS anchorRunId FROM team_runs ORDER BY thread_id, created_at DESC, team_id`;
    for (const { threadId, ...anchor } of runs) {
      const entry = getAnchor(threadId);
      if (terminal(anchor.status)) entry.summaryAnchors.push(anchor);
      else entry.activeTeamId = anchor.teamId;
    }
    const proposals = yield* sql<
      Omit<ProposalAnchor, "teamId"> & { threadId: ThreadId; teamId: string | null }
    >`
      SELECT thread_id AS threadId, proposal_id AS proposalId, status, team_id AS teamId,
        created_at AS createdAt, after_turn_item_id AS afterTurnItemId, anchor_run_id AS anchorRunId
      FROM team_proposals ORDER BY thread_id, created_at DESC, proposal_id`;
    for (const { threadId, teamId, ...anchor } of proposals) {
      const entry = getAnchor(threadId);
      if (anchor.status === "pending") entry.hasPendingProposal = true;
      entry.proposalAnchors.push(teamId === null ? anchor : { ...anchor, teamId });
    }
    return [...index.values()];
  }, sql.withTransaction);

  return TeamStore.of({
    receipt,
    activeTeamId: Effect.fn("TeamStore.activeTeamId")(function* (threadId) {
      const [row] = yield* sql<{
        team_id: string;
      }>`SELECT team_id FROM team_runs WHERE thread_id=${threadId} AND status NOT IN ('completed','cancelled','failed')`;
      return row?.team_id ?? null;
    }),
    readContext: Effect.fn("TeamStore.readContext")(function* (teamId) {
      const [row] = yield* sql<{
        runtime_json: string | null;
      }>`SELECT runtime_json FROM team_runs WHERE team_id=${teamId}`;
      return row?.runtime_json ? yield* runtimeJson.decode(row.runtime_json) : null;
    }),
    recoverable: sql<{
      threadId: ThreadId;
      teamId: string;
    }>`SELECT thread_id AS threadId,team_id AS teamId FROM team_runs r WHERE runtime_json IS NOT NULL AND
       (status NOT IN ('completed','cancelled','failed') OR EXISTS(SELECT 1 FROM team_effects e WHERE e.team_id=r.team_id AND e.completed=0))`,
    createRun,
    createProposal,
    closeProposal,
    commit,
    appendAttemptHistory,
    appendTimelineEvent,
    getRunHistory,
    readRunDetail,
    getThreadState,
    listThreadAnchors,
    listEventsAfterSeq,
    listPendingEffects: Effect.fn("TeamStore.listPendingEffects")(function* (teamId) {
      const rows = yield* sql<{ effect_id: string; kind: string; payload_json: string }>`
        SELECT effect_id, kind, payload_json FROM team_effects
        WHERE team_id = ${teamId} AND completed = 0 ORDER BY seq, effect_id`;
      return yield* Effect.forEach(rows, (row) =>
        payloadJson
          .decode(row.payload_json)
          .pipe(Effect.map((payload) => ({ effectId: row.effect_id, kind: row.kind, payload }))),
      );
    }),
    completeEffect: Effect.fn("TeamStore.completeEffect")(function* ({ teamId, effectId }) {
      yield* sql`UPDATE team_effects SET completed = 1 WHERE team_id = ${teamId} AND effect_id = ${effectId}`;
    }),
    registerArtifact: Effect.fn("TeamStore.registerArtifact")(function* ({
      teamId,
      artifactId,
      kind,
    }) {
      yield* sql`INSERT INTO team_artifacts(team_id, artifact_id, kind)
        VALUES (${teamId}, ${artifactId}, ${kind})`;
    }),
    artifactKind: Effect.fn("TeamStore.artifactKind")(function* ({ teamId, artifactId }) {
      const [row] = yield* sql<{ kind: string }>`SELECT kind FROM team_artifacts
        WHERE team_id = ${teamId} AND artifact_id = ${artifactId}`;
      return row ? yield* decodeArtifactKind(row.kind) : null;
    }),
  });
});

const database = Layer.unwrap(
  Effect.gen(function* () {
    const { stateDir } = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(stateDir, "team-runs");
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if ((yield* fs.lstat(directory)).type !== "Directory")
      return yield* new TeamStoreError({ reason: "unsafe_path" });
    const filename = path.join(directory, "team.sqlite");
    const existing = yield* fs.lstat(filename).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
    );
    if (existing && (existing.type !== "File" || Option.getOrElse(existing.nlink, () => 1n) !== 1n))
      return yield* new TeamStoreError({ reason: "unsafe_path" });
    return NodeSqliteClient.layer({ filename });
  }),
);

export const layer = Layer.effect(TeamStore, make).pipe(Layer.provide(database));
