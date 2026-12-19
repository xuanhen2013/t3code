import {
  WorkbenchRpcError,
  type ThreadId,
  type WorkbenchControlInput,
  type WorkbenchGetInput,
  type WorkbenchMutationResult,
  type WorkbenchPatchSpecInput,
  type WorkbenchResolveActionInput,
  type WorkbenchStartWaveInput,
  type WorkbenchSubscribeInput,
  type WorkbenchReadArtifactInput,
} from "@t3tools/contracts";
import { specMarkdown } from "@t3tools/shared/workbench";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as Option from "effect/Option";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as FileSystem from "effect/FileSystem";
import type * as Path from "effect/Path";
import * as Arena from "./ArenaReducer.ts";
import * as Build from "./BuildReducer.ts";
import { buildPacket } from "./BuildRunner.ts";
import * as Engine from "./WorkbenchEngine.ts";
import * as Store from "./WorkbenchStore.ts";
import { matchesWorker } from "./WorkbenchToolPolicy.ts";
import { invalid, readDiff, refused } from "./WorkbenchWorkers.ts";

type Request =
  | WorkbenchControlInput
  | WorkbenchPatchSpecInput
  | WorkbenchStartWaveInput
  | WorkbenchResolveActionInput;
function receipt(input: Request, method: string, human: boolean): Store.WorkbenchRequest {
  return {
    threadId: input.threadId,
    requestId: input.requestId,
    requestDigest: Store.canonicalDigest({ method, input, human }),
  };
}
function required(result: WorkbenchMutationResult | null) {
  if (!result)
    throw new WorkbenchRpcError({
      code: "invalid_state",
      message: "Workbench request was not applied.",
    });
  return result;
}
const make = Effect.gen(function* () {
  const store = yield* Store.WorkbenchStore;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const engine = yield* Engine.make;
  const { workers, environmentId, candidates } = engine;
  const io = yield* Effect.context<
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
  >();
  const safe = <A, E>(
    op: Effect.Effect<
      A,
      E,
      ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path
    >,
  ) => op.pipe(Effect.provide(io), Effect.mapError(Store.failure));
  const events = yield* Effect.serviceOption(EventSink.EventSinkV2);
  const scope = yield* Effect.scope;
  const retire = Effect.fn("WorkbenchService.retire")(function* (threadId?: ThreadId) {
    for (const resource of yield* store.arenas(threadId)) {
      // Shell queries filter out deleted threads. Recovery needs the canonical tombstone.
      if (!threadId) {
        const records = yield* threads.getThreadRecords(resource.threadId, []).pipe(Effect.option);
        if (Option.isNone(records) || !records.value.thread.deletedAt) continue;
      }
      yield* store.transact(resource, (state) => Arena.retire(state, candidates.location));
      yield* engine.start(resource.waveId);
    }
  });
  const recover = Effect.gen(function* () {
    if (Option.isSome(events)) {
      const afterSequence = yield* events.value.latestSequence();
      yield* events.value.stream({ eventType: "thread.deleted", afterSequence }).pipe(
        Stream.runForEach(({ event }) =>
          retire(event.threadId).pipe(Effect.ignoreCause({ log: true })),
        ),
        Effect.ignoreCause({ log: true }),
        Effect.forkIn(scope),
      );
      yield* retire().pipe(Effect.ignoreCause({ log: true }));
    }
    yield* engine.start();
  });
  const patchSpec = Effect.fn("WorkbenchService.patchSpec")(
    function* (input: WorkbenchPatchSpecInput, human = true) {
      const { threadId, patch } = input;
      const request = receipt(input, "patch", human);
      const thread = yield* workers.parent(threadId);
      const prior = yield* store.receipt(request);
      if (prior) return prior;
      const resource = { threadId, request, projectId: thread.projectId };
      if ("kind" in patch) {
        if (!human) return yield* refused("This edit requires a user.");
        if (patch.kind === "rename")
          return required(
            yield* store.transact(resource, ({ spec }) => {
              if (patch.expectedTitle !== spec.title)
                throw new WorkbenchRpcError({
                  code: "revision_conflict",
                  message: "The spec title has changed.",
                });
              return { edits: [{ spec: { ...spec, title: patch.title } }] };
            }),
          );
        if (patch.kind === "delete")
          return required(
            yield* store.transact(
              { ...resource, block: patch },
              ({ spec, base, at, proposals }) => {
                const removed = spec.blocks.find((b) => b.blockId === patch.blockId);
                if (!removed || removed.blockVersion !== patch.expectedBlockVersion)
                  throw new WorkbenchRpcError({
                    code: "revision_conflict",
                    message: "This block has changed.",
                    conflict: {
                      base,
                      current: removed ?? null,
                      proposed: {
                        blockId: patch.blockId,
                        expectedBlockVersion: patch.expectedBlockVersion,
                      },
                    },
                  });
                if (removed.kind !== "goal" && removed.kind !== "slice")
                  throw invalid("Only goals and slices can be removed.");
                if (proposals.some((p) => p.blockId === patch.blockId))
                  throw invalid("Resolve pending proposals before removing this block.");
                const blocks = spec.blocks.filter((b) => b !== removed);
                if (
                  blocks.some(
                    (b) => b.kind === "slice" && b.content.dependsOn.includes(patch.blockId),
                  )
                )
                  throw invalid("Another slice depends on this one.");
                const toRevision = spec.specRevision + 1;
                return {
                  edits: [
                    {
                      spec: { ...spec, blocks, specRevision: toRevision },
                      removed,
                      change: {
                        specId: spec.id,
                        author: "human",
                        fromRevision: spec.specRevision,
                        toRevision,
                        changedBlockIds: [removed.blockId],
                        at,
                      },
                    },
                  ],
                };
              },
            ),
          );
        const view = yield* store.get(threadId);
        if (!view.spec) return yield* invalid("No spec to export.");
        return required(
          yield* store.transact(resource, (state) => ({ markdown: specMarkdown(state.spec) })),
        );
      }
      const { value, ...fields } = patch;
      if (value?.kind === "evidence") {
        yield* workers.validateSources(threadId, yield* workers.workspace(thread), [
          value.content.source,
        ]);
      }
      if (
        value?.kind === "decision" &&
        !human &&
        (value.content.sourceWaveId || value.content.sourceRef)
      )
        return yield* refused("Only Council can attest to an agent decision.");
      return required(
        yield* store.transact({ ...resource, block: patch }, (state) => {
          const stamped =
            value?.kind === "evidence"
              ? {
                  kind: "evidence" as const,
                  content: {
                    ...value.content,
                    attemptId: (human ? "human/" : "agent/") + state.id,
                    observedAt: state.at,
                  },
                }
              : value;
          return Engine.patchSpec(
            environmentId,
            state,
            stamped ? { ...fields, value: stamped } : fields,
            human,
          );
        }),
      );
    },
    Effect.tap(() => engine.start()),
    safe,
  );
  const startWave = Effect.fn("WorkbenchService.startWave")(function* (
    input: WorkbenchStartWaveInput,
    human = true,
  ) {
    const { threadId } = input;
    const request = receipt(input, "start", human);
    const thread = yield* workers.parent(threadId);
    const prior = yield* store.receipt(request);
    if (prior) {
      // A dropped connection can interrupt the first wake after the commit.
      if (prior.wave) yield* engine.start(prior.wave.id);
      return prior;
    }
    if (input.kind === "arena") {
      if (!human && input.overrides?.includeDirty)
        return yield* refused("Only a user can include uncommitted changes.");
      const checkout = yield* candidates.freeze(yield* workers.workspace(thread));
      const prepared = yield* workers.prepareArena(thread, input.overrides, human);
      const frozenInputSha = input.overrides?.includeDirty
        ? yield* candidates.freezeInput(checkout)
        : undefined;
      const result = required(
        yield* store.transact({ threadId, projectId: thread.projectId, request }, (state) =>
          Arena.start(
            environmentId,
            state,
            input,
            prepared,
            checkout,
            frozenInputSha,
            candidates.location,
          ),
        ),
      );
      yield* engine.start(result.wave!.id);
      return result;
    }
    if (input.kind === "build") {
      if (input.target?.kind === "diff")
        return yield* invalid("Choose a spec or a slice to build.");
      const checkout = yield* candidates.freeze(yield* workers.workspace(thread));
      const view = yield* store.get(threadId);
      const slices = yield* Effect.try({
        try: () => Build.selectSlices(view.spec, input),
        catch: Store.failure,
      });
      const prepared = yield* workers.prepareBuild(thread, input, human, slices);
      const result = required(
        yield* store.transact({ threadId, projectId: thread.projectId, request }, (state) =>
          Build.startBuild(
            environmentId,
            state,
            input,
            prepared,
            checkout,
            slices,
            candidates.location,
          ),
        ),
      );
      yield* engine.start(result.wave!.id);
      return result;
    }
    if (input.target?.kind === "diff" && input.kind !== "council")
      return yield* invalid("Diff review requires Council.");
    const prepared = yield* workers.prepare(thread, input, human);
    const diff =
      input.target?.kind === "diff"
        ? yield* readDiff(prepared.context.cwd, input.target)
        : undefined;
    const result = required(
      yield* store.transact({ threadId, projectId: thread.projectId, request }, (state) =>
        Engine.startWave(state, input, prepared, diff),
      ),
    );
    yield* engine.start(result.wave!.id);
    return result;
  }, safe);
  const control = Effect.fn("WorkbenchService.control")(function* (
    input: WorkbenchControlInput,
    human = true,
  ) {
    const { threadId, waveId } = input;
    const thread = yield* workers.parent(threadId);
    const request = receipt(input, "control", human);
    const limit = yield* workers.dispatchLimit(thread);
    const result = required(
      yield* store.transact({ threadId, projectId: thread.projectId, request, waveId }, (state) =>
        state.wave?.kind === "build"
          ? Build.control(environmentId, state, input, limit, human, candidates.location)
          : state.wave?.kind === "arena"
            ? Arena.control(environmentId, state, input, limit, human, candidates.location)
            : Engine.control(state, input, limit, human),
      ),
    );
    yield* engine.start(waveId);
    return result;
  }, safe);
  const resolveAction = Effect.fn("WorkbenchService.resolveAction")(function* (
    input: WorkbenchResolveActionInput,
  ) {
    const { threadId } = input;
    const request = receipt(input, "resolve", true);
    const thread = yield* workers.parent(threadId);
    const prior = yield* store.receipt(request);
    if (prior) {
      if (prior.wave) yield* engine.start(prior.wave.id);
      return prior;
    }
    const snapshot = yield* store.get(threadId);
    const action = snapshot.actions.find((a) => a.actionId === input.actionId);
    const race = snapshot.waves.find((w) => w.id === action?.waveId)?.arena;
    let overrides: Parameters<typeof Arena.authorize>[4];
    if (
      race &&
      action?.kind === "request_capability" &&
      input.decision === "accept" &&
      action.digest === input.digest &&
      action.waveId === input.waveId &&
      input.kind === action.kind
    ) {
      const prepared = yield* workers.prepareArena(
        thread,
        { participants: input.arena?.participants ?? race.participants.map((p) => p.model) },
        false,
      );
      const checkout = yield* candidates.freeze(prepared.context.cwd);
      const frozenInputSha = input.arena?.includeDirty
        ? yield* candidates.freezeInput(checkout)
        : undefined;
      overrides = { prepared, checkout, frozenInputSha };
    }
    const proposal = snapshot.proposals.find((p) => p.proposalId === action?.proposalId);
    const resource = {
      threadId,
      projectId: thread.projectId,
      request,
      ...(action?.waveId ? { waveId: action.waveId } : {}),
      ...(proposal ? { block: proposal } : {}),
    };
    const result = required(
      yield* store.transact(resource, (state) =>
        state.wave?.kind === "build"
          ? Build.authorize(environmentId, state, input, candidates.location)
          : state.wave?.kind === "arena"
            ? Arena.authorize(environmentId, state, input, candidates.location, overrides)
            : Engine.resolveAction(environmentId, state, input),
      ),
    );
    yield* engine.start();
    return result;
  }, safe);
  const readForAgent = Effect.fn("WorkbenchService.readForAgent")(function* (
    threadId: ThreadId,
    artifactId?: string,
    byteOffset?: number,
  ) {
    const shell = yield* threads.getThreadShell(threadId);
    if (!shell || shell.archivedAt || shell.deletedAt || shell.linkOrigin)
      return yield* refused("An active local caller is required.");
    if (shell.lineage.workbenchWorker) {
      const active = yield* store.grant(threadId);
      if (
        !active ||
        !matchesWorker(shell, active) ||
        artifactId ||
        !active.context.grant.tools.includes("t3_spec_read")
      )
        return yield* refused("Only this attempt's frozen input is available.");
      return {
        input:
          active.wave.kind === "build" || active.wave.kind === "arena"
            ? buildPacket(active.context, active.attempt, active.wave).packet
            : active.context.packet,
      };
    }
    yield* workers.parent(threadId);
    if (!artifactId) {
      const { spec, waves, attempts } = yield* store.get(threadId);
      return {
        spec,
        waves,
        results: attempts
          .flatMap((a) => (a.resultRef ? [{ attemptId: a.id, artifactId: a.resultRef }] : []))
          .slice(-64),
      };
    }
    const artifact = yield* store.artifact(threadId, artifactId);
    if (
      !artifact ||
      artifact.kind === "gate_log" ||
      artifact.kind === "candidate_diff" ||
      artifact.kind === "diff"
    )
      return yield* refused("Artifact not available.");
    return yield* store.readArtifact({
      threadId,
      artifactId,
      kind: artifact.kind,
      byteLimit: 16384,
      ...(byteOffset === undefined ? {} : { byteOffset }),
    });
  }, safe);
  return {
    patchSpec,
    startWave,
    control,
    resolveAction,
    readForAgent,
    get: ({ threadId }: WorkbenchGetInput) => store.get(threadId),
    readArtifact: Effect.fn("WorkbenchService.readArtifact")(function* (
      input: WorkbenchReadArtifactInput,
    ) {
      // A comparison can address the sealed diff by candidate or by its stored patch ID.
      if (input.kind === "candidate_diff" && input.artifactId.startsWith("candidate-")) {
        const page = yield* store.readArtifact({
          ...input,
          artifactId: candidates.patchArtifactId(input.artifactId),
        });
        return { ...page, artifactId: input.artifactId };
      }
      if (input.kind !== "gate_log") return yield* store.readArtifact(input);
      const snapshot = yield* store.get(input.threadId);
      const gate = snapshot.waves.find(
        (w) =>
          w.build?.gate.artifactId === input.artifactId ||
          w.arena?.participants.some((p) => p.gate.artifactId === input.artifactId),
      );
      const attempt = snapshot.attempts.find(
        (a) => a.stage === "gate" && a.resultRef === input.artifactId,
      );
      const teamId = gate?.id ?? attempt?.waveId;
      if (!teamId) return yield* refused("Unknown gate log.");
      const {
        teamId: _team,
        kind,
        ...page
      } = yield* candidates.artifacts.read({ ...input, teamId });
      if (kind !== "gates") return yield* refused("Unknown gate log.");
      return { ...page, kind: "gate_log" as const };
    }, Effect.mapError(Store.failure)),
    subscribe: ({ threadId }: WorkbenchSubscribeInput) => store.subscribe(threadId),
    recover,
  };
});
export class WorkbenchService extends Context.Service<
  WorkbenchService,
  Effect.Success<typeof make>
>()("t3/workbench/WorkbenchService") {}
export const layer = Layer.effect(WorkbenchService, make);
