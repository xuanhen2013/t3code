import { digestText as keyOf, uniqueId } from "./TeamIdentity.ts";
import {
  TeamDag,
  TeamRpcError,
  type RunId,
  type TeamCommandInput,
  type TeamCommandResult,
  type TeamFrame,
  type TeamGetInput,
  type TeamGetResult,
  type TeamHistoryInput,
  type TeamHistoryResult,
  type TeamReadArtifactInput,
  type TeamReadArtifactResult,
  type TeamRespondInput,
  type TeamRespondResult,
  type TeamSnapshot,
  type TeamStartInput,
  type TeamStartResult,
  type TeamSubscribeInput,
  type ThreadId,
  type TeamCommand,
  type TeamNodeState,
  type TeamRunChanges,
} from "@t3tools/contracts";
import { resolveProjectScripts } from "@t3tools/shared/projectScripts";
import { diffTaskLedgers } from "@t3tools/shared/teamLedger";
import { computeImpactClosure } from "@t3tools/shared/teamGraph";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as GitWorkflowService from "../git/GitWorkflowService.ts";
import type * as TaskFolders from "../workspace/TaskFolders.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as T3ProjectFileLoader from "../project/T3ProjectFileLoader.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as TeamArtifacts from "./TeamArtifacts.ts";
import * as TeamEngine from "./TeamEngine.ts";
import { parseGateScript } from "./TeamGateRunner.ts";
import { gitResult } from "./TeamGitSnapshot.ts";
import * as TeamService from "./TeamService.ts";
import * as TeamStore from "./TeamStore.ts";
import { acknowledgeChanges, terminal, type TeamContext } from "./TeamRecovery.ts";
import { amendRun, changeIntent, invalid, nodesOf, pending, planStates } from "./TeamDispatcher.ts";
import { projectCommandsForAgent } from "../workspace/TaskFolders.ts";

type IO =
  | FileSystem.FileSystem
  | Path.Path
  | ChildProcessSpawner.ChildProcessSpawner
  | GitWorkflowService.GitWorkflowService
  | TaskFolders.TaskFolders
  | ProjectService.ProjectService
  | ThreadManagement.ThreadManagementService;
type Reply<A> = Effect.Effect<A, TeamRpcError>;

export class TeamRuntime extends Context.Service<
  TeamRuntime,
  {
    readonly start: (input: TeamStartInput) => Reply<TeamStartResult>;
    readonly respond: (input: TeamRespondInput) => Reply<TeamRespondResult>;
    readonly command: (input: TeamCommandInput) => Reply<TeamCommandResult>;
    readonly get: (input: TeamGetInput) => Reply<TeamGetResult>;
    readonly history: (input: TeamHistoryInput) => Reply<TeamHistoryResult>;
    readonly subscribe: (input: TeamSubscribeInput) => Stream.Stream<TeamFrame, TeamRpcError>;
    readonly readArtifact: (
      input: TeamReadArtifactInput,
      terminalRead: boolean,
    ) => Reply<TeamReadArtifactResult>;
    readonly recover: Reply<void>;
    readonly mcp: TeamService.TeamService["Service"];
  }
>()("t3/team/TeamRuntime") {}

const isRpcError = Schema.is(TeamRpcError);
const isRevisionConflict = Schema.is(TeamStore.TeamRevisionConflict);
const isStoreError = Schema.is(TeamStore.TeamStoreError);
const decodeJson = Schema.decodeEffect(Schema.Json);
const fail = (error: unknown) => {
  if (isRpcError(error)) return error;
  if (isRevisionConflict(error))
    return new TeamRpcError({
      code: "revision_conflict",
      currentRevision: error.currentRevision,
      message: error.message,
    });
  if (isStoreError(error))
    return new TeamRpcError({
      code:
        error.reason === "request_reused" || error.reason === "unsafe_path"
          ? "invalid_request"
          : error.reason,
      message: error.message,
    });
  if (Schema.isSchemaError(error)) return invalid("Invalid team request.");
  return new TeamRpcError({
    code: "unavailable",
    message: "The team operation could not be completed.",
  });
};
const safe = <A>(operation: () => A) =>
  Effect.try({
    try: operation,
    catch: (error) =>
      isRpcError(error) ? error : invalid("The team graph or its references are invalid."),
  });
const entries = Schema.Record(Schema.String, Schema.String);
const amendment = Schema.Struct({
  summary: Schema.NonEmptyString,
  goal: Schema.optionalKey(Schema.NonEmptyString),
  constraints: Schema.optionalKey(entries),
  contracts: Schema.optionalKey(entries),
  facts: Schema.optionalKey(entries),
  dag: Schema.optionalKey(TeamDag),
});
const plan = Schema.Union([
  TeamDag,
  Schema.Struct({
    dag: TeamDag,
    goal: Schema.optionalKey(Schema.NonEmptyString),
    constraints: Schema.optionalKey(entries),
    contracts: Schema.optionalKey(entries),
    facts: Schema.optionalKey(entries),
  }),
]);
const decodePlan = Schema.decodeUnknownEffect(Schema.fromJsonString(plan));
const decodeAmend = Schema.decodeUnknownEffect(Schema.fromJsonString(amendment));
const noTeam = () =>
  new TeamRpcError({ code: "not_found", message: "No active team in this thread." });
const isLive = (state: TeamNodeState) => state.status === "running";
const make = Effect.gen(function* () {
  const env = yield* Effect.context<IO>();
  const store = yield* TeamStore.TeamStore;
  const engine = yield* TeamEngine.make;
  const artifacts = yield* TeamArtifacts.TeamArtifacts;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projects = yield* ProjectService.ProjectService;
  const projectFiles = yield* T3ProjectFileLoader.T3ProjectFileLoader;
  const settings = yield* ServerSettings.ServerSettingsService;
  const runIO = <A, E>(effect: Effect.Effect<A, E, IO>) =>
    effect.pipe(Effect.provide(env), Effect.mapError(fail));
  const coordinator = Effect.fn("TeamRuntime.coordinator")(function* (threadId: ThreadId) {
    const shell = yield* threads.getThreadShell(threadId);
    if (
      !shell ||
      shell.deletedAt !== null ||
      shell.archivedAt !== null ||
      shell.lineage.teamWorker ||
      shell.lineage.relationshipToParent === "subagent" ||
      shell.linkOrigin
    )
      return yield* invalid("A team needs an active local coordinator thread.");
    return shell;
  });
  const anchor = Effect.fn("TeamRuntime.anchor")(function* (threadId: ThreadId) {
    const snapshot = yield* threads.getThreadSnapshotWindow(threadId, { rowLimit: 1 });
    return snapshot.projection.visibleTurnItems.at(-1)?.item.id ?? null;
  });
  const begin = Effect.fn("TeamRuntime.start")(function* (
    input: TeamStartInput,
    proposalId?: string,
  ) {
    const { threadId, goal } = input;
    const requestId = proposalId
      ? "ws/accept/" + keyOf(proposalId + "/" + input.requestId)
      : "ws/start/" + keyOf(input.requestId);
    const prior = yield* store.receipt(threadId, requestId);
    if (prior?.type === "started")
      return { teamId: prior.snapshot.teamId, revision: prior.snapshot.revision, seq: prior.seq };
    const parent = yield* coordinator(threadId);
    const project = yield* projects.getById(parent.projectId);
    if (project._tag === "None") return yield* noTeam();
    const workspace = yield* engine.workspaces.freeze(threadId, project.value.workspaceRoot);
    const teamId = yield* uniqueId;
    const createdAt = yield* TeamEngine.timestamp;
    const snapshot: TeamSnapshot = {
      teamId,
      parentThreadId: threadId,
      projectId: parent.projectId,
      reqVersion: 1,
      revision: 1,
      seq: 0,
      status: "planning",
      publishOutcome: "none",
      createdAt,
      completedAt: null,
      afterTurnItemId: input.afterTurnItemId ?? (yield* anchor(threadId)),
      anchorRunId: input.anchorRunId ?? parent.activeRunId ?? parent.latestRunId,
      ledger: {
        reqVersion: 1,
        goal,
        constraints: {},
        contracts: {},
        facts: {},
        stepArtifacts: {},
        amendments: [],
      },
      dag: { phases: [] },
      nodeStates: {},
      pendingActions: [],
      pendingWorkerRequests: [],
      integration: null,
    };
    const current = yield* settings.getSettings;
    const file = yield* projectFiles.load(workspace.root);
    const fromFile = file._tag === "Some" ? (file.value.scripts ?? []) : [];
    const configured = Object.fromEntries(
      resolveProjectScripts(current, project.value).map((script) => [script.id, script.command]),
    );
    // Repository-supplied commands can be named, but never grant themselves permission to execute.
    const scripts = {
      ...Object.fromEntries(fromFile.map((script) => [script.name, script.command])),
      ...configured,
    };
    const approvedScripts =
      projectCommandsForAgent(
        parent.linkOrigin,
        parent,
        settings.managedPolicy?.limits?.maxRuntimeMode,
      ) === "permitted"
        ? configured
        : {};
    const runtime: TeamContext = {
      ...workspace,
      grants: input.grants ?? [],
      approvedScripts,
      scripts,
      workers: {},
      conflict: null,
      resolverAttempts: 0,
      finishRequested: false,
      changes: [],
      milestones: ["planning"],
    };
    const receipt = yield* store.createRun({
      snapshot,
      requestId,
      runtime,
      ...(proposalId ? { proposalId } : {}),
      effects: [TeamEngine.wake("planning", "Create the initial plan now.")],
    });
    yield* engine.notify(threadId);
    yield* engine.start({ threadId, teamId: receipt.teamId });
    return receipt;
  });

  const respond = Effect.fn("TeamRuntime.respond")(function* (input: TeamRespondInput) {
    const { threadId, proposalId, requestId } = input;
    if (input.decision === "decline") {
      const closed = yield* store.closeProposal({
        threadId,
        proposalId,
        requestId: "ws/decline/" + keyOf(requestId),
        status: "declined",
      });
      yield* engine.notify(threadId);
      yield* engine.agents.continueDirectly(threadId, proposalId);
      return { status: closed.status };
    }
    const proposal = (yield* store.getThreadState({ threadId })).proposals.find(
      (row) => row.proposalId === proposalId,
    );
    if (!proposal) return yield* noTeam();
    const receipt = yield* begin(
      {
        threadId,
        requestId,
        goal: proposal.goal,
        grants: input.grants ?? [],
        ...(proposal.afterTurnItemId ? { afterTurnItemId: proposal.afterTurnItemId } : {}),
        ...(proposal.anchorRunId ? { anchorRunId: proposal.anchorRunId } : {}),
      },
      proposalId,
    );
    return { teamId: receipt.teamId, status: "accepted" as const };
  });

  const modify = Effect.fn("TeamRuntime.modify")(function* (
    ref: { threadId: ThreadId; teamId: string; requestId: string; expectedRevision: number },
    command:
      | TeamCommand
      | { type: "plan" | "amend" | "finish"; runId: RunId | null; json?: string | undefined },
  ) {
    const { threadId, teamId, requestId, expectedRevision } = ref;
    const prior = yield* store.receipt(threadId, requestId);
    if (prior) {
      if (prior.type !== "changed" || prior.teamId !== teamId)
        return yield* invalid("This request ID has already been used.");
      return { revision: prior.revision, seq: prior.seq, status: prior.status };
    }
    const frame = yield* engine.load(ref);
    const { run, ctx } = frame;
    if (expectedRevision !== run.revision)
      return yield* new TeamStore.TeamRevisionConflict({
        expectedRevision,
        currentRevision: run.revision,
      });
    if (terminal(run.status)) return yield* noTeam();
    const save = (
      changes: TeamRunChanges,
      runtime = ctx,
      effects: readonly TeamStore.TeamEffect[] = [],
      timeline: readonly TeamStore.TimelineEntry[] = [],
    ) =>
      engine.commit(frame, changes, {
        requestId,
        runtime,
        effects,
        timeline,
        ...(command.type === "cancel" && command.reason ? { reason: command.reason } : {}),
      });
    const id = keyOf(requestId);
    switch (command.type) {
      case "plan": {
        if (run.dag.phases.length || run.status !== "planning")
          return yield* invalid("This team already has a plan.");
        const value = yield* decodePlan(command.json);
        const input = "dag" in value ? value : { dag: value };
        const nodeStates = yield* safe(() =>
          planStates(input.dag, run.reqVersion, ctx.scripts ?? ctx.approvedScripts),
        );
        const ledger = {
          ...run.ledger,
          goal: input.goal ?? run.ledger.goal,
          constraints: input.constraints ?? {},
          contracts: input.contracts ?? {},
          facts: input.facts ?? {},
        };
        return yield* save(
          { ledger, dag: input.dag, nodeStates, status: "running" },
          acknowledgeChanges(ctx, command.runId),
        );
      }
      case "amend": {
        if (
          !run.dag.phases.length ||
          ctx.conflict ||
          run.integration?.repositories?.some((r) => r.published)
        )
          return yield* invalid("This plan cannot be amended now.");
        const value = yield* decodeAmend(command.json);
        const reqVersion = run.reqVersion + 1;
        const ledger = {
          ...run.ledger,
          reqVersion,
          goal: value.goal ?? run.ledger.goal,
          constraints: { ...run.ledger.constraints, ...value.constraints },
          contracts: { ...run.ledger.contracts, ...value.contracts },
          facts: { ...run.ledger.facts, ...value.facts },
          amendments: [
            ...run.ledger.amendments,
            { reqVersion, summary: value.summary, updatedAt: yield* TeamEngine.timestamp },
          ],
        };
        const { changes, effects } = yield* safe(() =>
          amendRun(run, ledger, ctx.scripts ?? ctx.approvedScripts, value.dag),
        );
        const { changedKeys } = diffTaskLedgers(run.ledger, ledger);
        return yield* save(
          changes,
          {
            ...acknowledgeChanges(ctx, command.runId),
            finishRequested: false,
            changes: [...ctx.changes, { reqVersion, changedKeys }],
          },
          effects,
        );
      }
      case "change": {
        if (changeIntent(command) === "question") {
          return yield* save({}, ctx, [
            { kind: "question", effectId: "question/" + id, payload: { text: command.text } },
          ]);
        }
        if (run.integration?.repositories?.some((repo) => repo.published))
          return yield* invalid("Cannot amend a partially published team.");
        const pendingChanges = [...(ctx.pendingChanges ?? []), command.text];
        // Withdraw approval cards for the old plan before asking for a revision.
        const withdraw = run.pendingActions.length > 0 || ctx.finishRequested;
        return yield* save(
          withdraw ? { pendingActions: [], status: "running" } : {},
          {
            ...ctx,
            pendingChanges,
            finishRequested: false,
            milestones: ctx.milestones.filter((key) => !key.startsWith("synthesis/")),
          },
          [
            TeamEngine.wake(
              "change/" + id,
              "Read the pending requirement changes. Plan or amend if needed. If the plan already covers them, explain why.\n" +
                command.text,
            ),
          ],
          [
            {
              kind: "user_change_submitted",
              at: yield* TeamEngine.timestamp,
              nodeId: null,
              reqVersion: run.reqVersion,
              summary: command.text,
            },
          ],
        );
      }
      case "cancel": {
        const nodeStates = Object.fromEntries(
          Object.entries(run.nodeStates)
            .filter(([, s]) => isLive(s) || s.status === "pending")
            .map(([key, s]) => [key, { ...s, status: "cancelled" as const }]),
        );
        return yield* save({ status: "cancelled", nodeStates });
      }
      case "pause":
        if (run.status.startsWith("paused")) return yield* invalid("Already paused.");
        return yield* save({ status: "paused" });
      case "resume":
        if (run.status !== "paused" || ctx.conflict || run.pendingActions.length)
          return yield* invalid("Resolve pending actions before resuming.");
        return yield* save({ status: run.dag.phases.length ? "running" : "planning" });
      case "finish":
        if (
          !TeamEngine.allDone(run) ||
          ctx.pendingChanges?.length ||
          ctx.conflict ||
          ctx.verifiedAfterConflict === false ||
          run.status.startsWith("paused")
        )
          return yield* invalid("Finish requires settled workers and successful verification.");
        return yield* save({ status: "merging" }, { ...ctx, finishRequested: true });
      case "approveAction":
      case "rejectAction": {
        const action = run.pendingActions.find(
          (item) => item.actionId === command.actionId && item.kind === command.kind,
        );
        if (!action || run.status !== "paused_approval")
          return yield* invalid("This action is not awaiting approval.");
        if (command.type === "rejectAction")
          return yield* save({ status: "paused", pendingActions: [] });
        if (command.digest !== action.digest)
          return yield* invalid("The approved action has changed.");
        return yield* save(
          { status: action.kind === "gate_command" ? "running" : "merging", pendingActions: [] },
          { ...ctx, grants: [...(ctx.grants ?? []), { kind: action.kind, digest: action.digest }] },
        );
      }
      case "retry": {
        if (command.target === "publish") {
          if (!ctx.finishRequested || ctx.conflict || !TeamEngine.allDone(run))
            return yield* invalid("Publishing is not ready.");
          return yield* save({ status: "merging", pendingActions: [] });
        }
        const nodeId = command.nodeId;
        const node = nodesOf(run.dag).find((candidate) => candidate.id === nodeId);
        const current = run.nodeStates[nodeId];
        if (
          ctx.conflict ||
          !node ||
          !current ||
          isLive(current) ||
          (node.kind === "gate") !== (command.target === "gate") ||
          run.integration?.repositories?.some((r) => r.published)
        )
          return yield* invalid("Cannot retry this node.");
        const affected = computeImpactClosure(run.dag, [nodeId]);
        if (affected.some((key) => run.nodeStates[key]?.status === "running"))
          return yield* invalid("A dependent node is still running.");
        const nodeStates = Object.fromEntries(
          affected.map((key) => [key, pending(run.reqVersion, run.nodeStates[key])]),
        );
        return yield* save(
          { status: "running", nodeStates, pendingActions: [] },
          { ...ctx, finishRequested: false },
        );
      }
      case "resolveConflict": {
        if (run.status !== "paused_conflict" || !ctx.conflict)
          return yield* invalid("No merge conflict is pending.");
        if (command.strategy === "manual") return yield* engine.resolve(frame, requestId);
        return yield* engine.startAgent(frame, TeamEngine.resolverNode, 0, requestId);
      }
      case "skipPublish": {
        if (
          !run.integration ||
          (!ctx.conflict && !ctx.finishRequested) ||
          run.nodeStates.resolver?.status === "running"
        )
          return yield* invalid("The integration is not ready to preserve.");
        const integration = yield* engine.workspaces.preserve(run, ctx);
        const nodeStates = Object.fromEntries(
          Object.entries(run.nodeStates)
            .filter(([, state]) => isLive(state) || state.status === "pending")
            .map(([id, state]) => [id, { ...state, status: "cancelled" as const }]),
        );
        return yield* save({ status: "completed", integration, nodeStates });
      }
    }
  });

  const transact = (input: TeamCommandInput) =>
    modify({ ...input, requestId: "ws/command/" + keyOf(input.requestId) }, input.command).pipe(
      Effect.tap(() => engine.start(input)),
      engine.lock(input.threadId),
      runIO,
    );
  const mcp = TeamService.TeamService.of({
    propose: Effect.fn("TeamRuntime.propose")(
      function* (input: Parameters<TeamService.TeamService["Service"]["propose"]>[0]) {
        const { threadId, clientRequestId, ...details } = input;
        const parent = yield* coordinator(threadId);
        const requestId = "mcp/proposal/" + keyOf(clientRequestId);
        const prior = yield* store.receipt(threadId, requestId);
        if (prior?.type === "proposal") return prior.proposal;
        if (yield* store.activeTeamId(threadId))
          return yield* invalid("There is already an active team.");
        const proposal = yield* store.createProposal({
          requestId,
          proposal: {
            ...details,
            proposalId: yield* uniqueId,
            parentThreadId: threadId,
            status: "pending",
            afterTurnItemId: yield* anchor(threadId),
            anchorRunId: parent.activeRunId ?? parent.latestRunId,
            createdAt: yield* TeamEngine.timestamp,
          },
        });
        yield* engine.notify(threadId);
        return proposal;
      },
      (effect, input) => effect.pipe(engine.lock(input.threadId), runIO),
    ),
    read: Effect.fn("TeamRuntime.read")(function* ({ threadId }: { threadId: ThreadId }) {
      const caller = yield* threads.getThreadShell(threadId);
      if (!caller) return yield* noTeam();
      const id = caller.lineage.teamWorker ? caller.lineage.parentThreadId : threadId;
      if (!id) return yield* noTeam();
      const parent = yield* threads.getThreadRecords(id, []);
      const { activeRun, archivedRuns } = yield* store.getThreadState({ threadId: id, limit: 1 });
      const ctx = activeRun ? yield* store.readContext(activeRun.teamId) : null;
      const project = yield* projects.getById(parent.thread.projectId);
      if (project._tag === "None") return yield* noTeam();
      const cwd = ctx?.root ?? parent.thread.worktreePath ?? project.value.workspaceRoot;
      const gitRepo = ctx
        ? ctx.checkouts.length > 0
        : (yield* gitResult(cwd, ["rev-parse", "--is-inside-work-tree"])).code === 0;
      const { profiles } = yield* engine.capabilities.catalog(parent, cwd, gitRepo);
      const capabilities = Object.fromEntries(
        Object.entries(profiles).map(
          ([name, { health, resolvedModel, trail, workspace, enforcement }]) => [
            name,
            { health, resolvedModel, trail, workspace, enforcement },
          ],
        ),
      );
      return yield* decodeJson({
        capabilities,
        ...(activeRun
          ? {
              ...activeRun,
              ...(id === threadId
                ? {
                    instructions: TeamService.coordinatorGuide,
                    pendingChanges: ctx?.pendingChanges ?? [],
                    gateIds: Object.entries(ctx?.scripts ?? ctx?.approvedScripts ?? {}).flatMap(
                      ([id, script]) => (parseGateScript(script) ? [id] : []),
                    ),
                  }
                : {}),
            }
          : { activeRun: null, archivedRuns }),
      });
    }, runIO),
    apply: Effect.fn("TeamRuntime.apply")(
      function* (input: Parameters<TeamService.TeamService["Service"]["apply"]>[0]) {
        const { threadId, operation, expectedRevision } = input;
        const parent = yield* coordinator(threadId);
        const requestId = "mcp/apply/" + keyOf(input.clientRequestId);
        const prior = yield* store.receipt(threadId, requestId);
        if (prior?.type === "changed")
          return { revision: prior.revision, seq: prior.seq, status: prior.status };
        const teamId = yield* store.activeTeamId(threadId);
        if (!teamId) return yield* noTeam();
        const ref = { teamId, threadId, requestId, expectedRevision };
        const receipt = yield* modify(
          ref,
          operation === "plan" || operation === "amend" || operation === "finish"
            ? { type: operation, json: input.json, runId: parent.activeRunId }
            : { type: operation },
        );
        yield* engine.start(ref);
        return receipt;
      },
      (effect, input) => effect.pipe(engine.lock(input.threadId), runIO),
    ),
  });

  const subscribe = (input: TeamSubscribeInput): Stream.Stream<TeamFrame, TeamRpcError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading the snapshot, so commits during the read cannot be lost.
        const updates = Stream.fromSubscription(yield* PubSub.subscribe(engine.changes));
        const { threadId, teamId } = input;
        if (!threadId) {
          const index = store
            .listThreadAnchors()
            .pipe(Effect.map((anchors) => ({ type: "index" as const, anchors })));
          return Stream.concat(
            Stream.fromEffect(index),
            updates.pipe(
              Stream.debounce("50 millis"),
              Stream.mapEffect(() => index),
            ),
          ).pipe(
            Stream.changesWith((a, b) => JSON.stringify(a.anchors) === JSON.stringify(b.anchors)),
            Stream.map((frame): TeamFrame => frame),
          );
        }
        let cursor = input.afterSeq;
        const batch: TeamStore.StoreResult<readonly TeamFrame[]> = Effect.gen(function* () {
          const filter = teamId === undefined ? { threadId } : { threadId, teamId };
          if (cursor !== undefined) {
            const events = yield* store.listEventsAfterSeq({
              ...filter,
              afterSeq: cursor,
              limit: 500,
            });
            if (
              events.length &&
              events.length < 500 &&
              (teamId !== undefined || events[0]?.seq === cursor + 1)
            ) {
              cursor = events.at(-1)?.seq;
              return events.map((event) => ({ type: "delta" as const, event }));
            }
          }
          const { seq, ...state } = yield* store.getThreadState(filter);
          if (cursor === seq) return [];
          const type = cursor === undefined ? ("snapshot" as const) : ("reset" as const);
          cursor = seq;
          return [{ type, seq, state }];
        });
        return Stream.concat(
          Stream.fromEffect(batch),
          updates.pipe(
            Stream.filter((id) => id === threadId),
            Stream.mapEffect(() => batch),
          ),
        ).pipe(Stream.flatMap((frames) => Stream.fromIterable(frames)));
      }),
    ).pipe(Stream.mapError(fail));
  return TeamRuntime.of({
    mcp,
    start: Effect.fn("TeamRuntime.startLocked")((input: TeamStartInput) =>
      begin(input).pipe(engine.lock(input.threadId), runIO),
    ),
    respond: Effect.fn("TeamRuntime.respondLocked")((input: TeamRespondInput) =>
      respond(input).pipe(engine.lock(input.threadId), runIO),
    ),
    command: transact,
    get: Effect.fn("TeamRuntime.get")((input: TeamGetInput) => runIO(store.getThreadState(input))),
    history: Effect.fn("TeamRuntime.history")(({ teamId, threadId }: TeamHistoryInput) =>
      runIO(store.getRunHistory(teamId, threadId)),
    ),
    subscribe,
    readArtifact: Effect.fn("TeamRuntime.readArtifact")(function* (
      input: TeamReadArtifactInput,
      terminalRead: boolean,
    ) {
      if (!terminalRead && (yield* store.artifactKind(input)) === "gates")
        return yield* new TeamRpcError({
          code: "forbidden",
          message: "Terminal read access is required.",
        });
      return yield* artifacts.read(input);
    }, runIO),
    recover: runIO(
      Effect.gen(function* () {
        for (const ref of yield* store.recoverable) yield* engine.start(ref);
      }),
    ),
  });
});

export const layer = Layer.effect(TeamRuntime, make).pipe(
  Layer.provide(TeamArtifacts.layer),
  Layer.provide(T3ProjectFileLoader.layer),
);
export const layerMcp = Layer.effect(
  TeamService.TeamService,
  TeamRuntime.pipe(Effect.map((service) => service.mcp)),
);
