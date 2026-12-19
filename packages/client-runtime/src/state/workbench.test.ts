import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  WS_METHODS,
  type AuthSessionState,
  type ScopedThreadRef,
  type ServerConfig,
  type WorkbenchFrame,
  type WorkbenchGetResult,
  type WorkbenchIndexEntry,
  type WorkbenchSubscribeInput,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, AtomRegistry } from "effect/reactivity";

import { PrimaryConnectionTarget } from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";
import { createServerEnvironmentAtoms } from "./server.ts";
import { createEnvironmentSessionAtoms } from "./session.ts";
import { createWorkbenchAtoms } from "./workbench.ts";

const environmentId = EnvironmentId.make("environment-a");
const otherEnvironmentId = EnvironmentId.make("environment-b");
const threadId = ThreadId.make("thread-a");
const at = "2026-11-01T00:00:00.000Z";
const entry: WorkbenchIndexEntry = {
  threadId,
  hasSpec: true,
  activeWaveCount: 1,
  pendingActionCount: 0,
  updatedAt: at,
};
const state = (seq: number, title: string): WorkbenchGetResult => ({
  threadId,
  seq,
  spec: {
    id: "spec-a",
    projectId: ProjectId.make("project-a"),
    ownerThreadId: threadId,
    title,
    specRevision: 1,
    blocks: [],
  },
  proposals: [],
  waves: [],
  attempts: [],
  actions: [],
});

interface Subscription {
  readonly environmentId: EnvironmentId;
  readonly input: WorkbenchSubscribeInput;
  readonly frames: Queue.Queue<WorkbenchFrame>;
  readonly stopped: Deferred.Deferred<void>;
}

const makeHarness = Effect.fn("TestWorkbench.makeHarness")(function* (viaServer = false) {
  const opened = yield* Queue.unbounded<Subscription>();
  const subscriptions: WorkbenchSubscribeInput[] = [];
  const supervisors = new Map<
    EnvironmentId,
    EnvironmentSupervisor.EnvironmentSupervisor["Service"]
  >();
  for (const id of [environmentId, otherEnvironmentId]) {
    const target = new PrimaryConnectionTarget({
      environmentId: id,
      label: "test",
      httpBaseUrl: `https://${id}.example.test`,
      wsBaseUrl: `wss://${id}.example.test`,
    });
    const client = {
      [WS_METHODS.workbenchSubscribe]: (input: WorkbenchSubscribeInput) =>
        Stream.unwrap(
          Effect.gen(function* () {
            const frames = yield* Queue.unbounded<WorkbenchFrame>();
            const stopped = yield* Deferred.make<void>();
            yield* Effect.addFinalizer(() => Deferred.succeed(stopped, undefined));
            subscriptions.push(input);
            yield* Queue.offer(opened, { environmentId: id, input, frames, stopped });
            return Stream.fromQueue(frames);
          }),
        ),
    } as unknown as RpcSession["client"];
    supervisors.set(
      id,
      EnvironmentSupervisor.EnvironmentSupervisor.of({
        target,
        session: yield* SubscriptionRef.make(Option.some({ client } as RpcSession)),
        prepared: yield* SubscriptionRef.make(
          Option.some({
            environmentId: id,
            label: target.label,
            httpBaseUrl: target.httpBaseUrl,
            socketUrl: `${target.wsBaseUrl}/ws`,
            httpAuthorization: { _tag: "Bearer" as const, token: "test-token" },
            target,
          }),
        ),
      } as unknown as EnvironmentSupervisor.EnvironmentSupervisor["Service"]),
    );
  }
  const environment = EnvironmentRegistry.EnvironmentRegistry.of({
    run: (id, effect) =>
      Effect.provideService(
        effect,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(id)!,
      ),
    followStream: (id, stream) =>
      Stream.provideService(
        stream,
        EnvironmentSupervisor.EnvironmentSupervisor,
        supervisors.get(id)!,
      ),
  } as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const sessionState = {
    authenticated: true,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: [],
      sessionMethods: [],
      sessionCookieName: "t3_session",
    },
    scopes: ["orchestration:read", "orchestration:operate"],
  } satisfies AuthSessionState;
  const sessions = new Map<EnvironmentId, AuthSessionState>([
    [environmentId, sessionState],
    [otherEnvironmentId, sessionState],
  ]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environment),
      Layer.succeed(EnvironmentServers.EnvironmentServers, {
        subscription: {},
        projection: () => Stream.succeed(Option.none()),
        workspaceSnapshots: () => Stream.succeed([]),
      } as unknown as EnvironmentServers.EnvironmentServers["Service"]),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        {} as Persistence.EnvironmentCacheStore["Service"],
      ),
      RpcHttp.layerRemoteHttpClient((input) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        const id = url.includes(`${otherEnvironmentId}.example.test`)
          ? otherEnvironmentId
          : environmentId;
        return Promise.resolve(Response.json(sessions.get(id)));
      }),
    ),
  );
  const configs = Atom.family((_id: EnvironmentId) => Atom.make<ServerConfig | null>(null));
  const atoms = viaServer
    ? createServerEnvironmentAtoms(runtime, { initialConfigValueAtom: configs }).workbench
    : createWorkbenchAtoms(runtime, configs);
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (value) =>
    Effect.sync(() => value.dispose()),
  );
  const observeThread = (ref: ScopedThreadRef, values: Queue.Queue<WorkbenchGetResult>) =>
    registry.subscribe(atoms.threadAtom(ref), (value) => {
      if (value != null) Queue.offerUnsafe(values, value);
    });
  const reconnect = (id = environmentId) =>
    SubscriptionRef.update(
      supervisors.get(id)!.session,
      Option.map((value) => ({ ...value })),
    );
  const setScopes = (id: EnvironmentId, scopes: NonNullable<AuthSessionState["scopes"]>) => {
    sessions.set(id, { ...sessionState, scopes });
    registry.refresh(createEnvironmentSessionAtoms(runtime).sessionStateAtom(id));
  };
  return { atoms, configs, opened, observeThread, reconnect, registry, subscriptions, setScopes };
});

describe("workbench subscriptions", () => {
  it.effect(
    "clears the visible index and details when read permission or protocol support is lost",
    () =>
      Effect.gen(function* () {
        for (const reason of ["permission", "protocol"] as const) {
          yield* Effect.gen(function* () {
            const h = yield* makeHarness(true);
            const indexes = yield* Queue.unbounded<ReadonlyMap<ThreadId, WorkbenchIndexEntry>>();
            const details = yield* Queue.unbounded<WorkbenchGetResult>();
            h.registry.subscribe(h.atoms.indexAtom(environmentId), (value) => {
              if (value) Queue.offerUnsafe(indexes, value);
            });
            h.registry.set(h.configs(environmentId), {
              workbenchProtocolVersion: 1,
            } as ServerConfig);
            const index = yield* Queue.take(h.opened);
            yield* Queue.offer(index.frames, { type: "index", seq: 1, entries: [entry] });
            yield* Queue.take(indexes);
            const ref = { environmentId, threadId };
            h.observeThread(ref, details);
            const detail = yield* Queue.take(h.opened);
            yield* Queue.offer(detail.frames, { type: "snapshot", state: state(1, "Secret") });
            expect((yield* Queue.take(details)).spec?.title).toBe("Secret");

            const indexCleared = yield* Queue.unbounded<void>();
            const detailCleared = yield* Queue.unbounded<void>();
            h.registry.subscribe(h.atoms.indexAtom(environmentId), (value) => {
              if (value === null) Queue.offerUnsafe(indexCleared, undefined);
            });
            h.registry.subscribe(h.atoms.threadAtom(ref), (value) => {
              if (value === null) Queue.offerUnsafe(detailCleared, undefined);
            });
            if (reason === "permission") h.setScopes(environmentId, []);
            else
              h.registry.set(h.configs(environmentId), {
                workbenchProtocolVersion: 0,
              } as unknown as ServerConfig);
            yield* Queue.take(indexCleared);
            yield* Queue.take(detailCleared);
            expect(h.registry.get(h.atoms.indexAtom(environmentId))).toBeNull();
            expect(h.registry.get(h.atoms.threadAtom(ref))).toBeNull();
            yield* Deferred.await(index.stopped);
            yield* Deferred.await(detail.stopped);
          }).pipe(Effect.scoped);
        }
      }),
  );

  it.effect(
    "keeps subscriptions and snapshots isolated between environments with the same thread ID",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const indexesA = yield* Queue.unbounded<ReadonlyMap<ThreadId, WorkbenchIndexEntry>>();
        const indexesB = yield* Queue.unbounded<ReadonlyMap<ThreadId, WorkbenchIndexEntry>>();
        const valuesA = yield* Queue.unbounded<WorkbenchGetResult>();
        const valuesB = yield* Queue.unbounded<WorkbenchGetResult>();
        h.registry.subscribe(h.atoms.indexAtom(environmentId), (value) => {
          if (value) Queue.offerUnsafe(indexesA, value);
        });
        h.registry.subscribe(h.atoms.indexAtom(otherEnvironmentId), (value) => {
          if (value) Queue.offerUnsafe(indexesB, value);
        });
        for (const id of [environmentId, otherEnvironmentId])
          h.registry.set(h.configs(id), { workbenchProtocolVersion: 1 } as ServerConfig);
        const indexes = [yield* Queue.take(h.opened), yield* Queue.take(h.opened)];
        const indexA = indexes.find((item) => item.environmentId === environmentId)!;
        const indexB = indexes.find((item) => item.environmentId === otherEnvironmentId)!;
        yield* Queue.offer(indexA.frames, { type: "index", seq: 1, entries: [entry] });
        yield* Queue.offer(indexB.frames, { type: "index", seq: 1, entries: [] });
        expect((yield* Queue.take(indexesA)).has(threadId)).toBe(true);
        expect((yield* Queue.take(indexesB)).has(threadId)).toBe(false);
        const refA = { environmentId, threadId };
        const refB = { environmentId: otherEnvironmentId, threadId };
        h.observeThread(refA, valuesA);
        h.observeThread(refB, valuesB);
        const detailA = yield* Queue.take(h.opened);
        expect(detailA.environmentId).toBe(environmentId);
        expect(h.registry.get(h.atoms.threadAtom(refB))).toBeNull();
        yield* Queue.offer(indexB.frames, { type: "index", seq: 2, entries: [entry] });
        yield* Queue.take(indexesB);
        const detailB = yield* Queue.take(h.opened);
        expect(detailB.environmentId).toBe(otherEnvironmentId);
        yield* Queue.offer(detailA.frames, { type: "snapshot", state: state(1, "Only A") });
        yield* Queue.offer(detailB.frames, { type: "snapshot", state: state(1, "Only B") });
        expect((yield* Queue.take(valuesA)).spec?.title).toBe("Only A");
        expect((yield* Queue.take(valuesB)).spec?.title).toBe("Only B");
        yield* Queue.offer(detailA.frames, { type: "snapshot", state: state(2, "Updated A") });
        expect((yield* Queue.take(valuesA)).spec?.title).toBe("Updated A");
        expect(h.registry.get(h.atoms.threadAtom(refB))?.spec?.title).toBe("Only B");
      }).pipe(Effect.scoped),
  );

  it.effect("does not open a detail stream for an ordinary thread absent from the index", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const indexes = yield* Queue.unbounded<ReadonlyMap<ThreadId, WorkbenchIndexEntry>>();
      const values = yield* Queue.unbounded<WorkbenchGetResult>();
      h.registry.subscribe(h.atoms.indexAtom(environmentId), (value) => {
        if (value != null) Queue.offerUnsafe(indexes, value);
      });
      h.observeThread({ environmentId, threadId }, values);
      h.registry.set(h.configs(environmentId), { workbenchProtocolVersion: 1 } as ServerConfig);
      const index = yield* Queue.take(h.opened);
      expect(index.input).toEqual({});
      yield* Queue.offer(index.frames, { type: "index", seq: 1, entries: [] });
      expect((yield* Queue.take(indexes)).size).toBe(0);
      expect(h.registry.get(h.atoms.threadAtom({ environmentId, threadId }))).toBeNull();
      expect(h.subscriptions).toEqual([{}]);
    }).pipe(Effect.scoped),
  );

  it.effect(
    "resubscribes after a gap and applies an authoritative same-sequence snapshot after reconnect",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        const indexes = yield* Queue.unbounded<ReadonlyMap<ThreadId, WorkbenchIndexEntry>>();
        const values = yield* Queue.unbounded<WorkbenchGetResult>();
        h.registry.subscribe(h.atoms.indexAtom(environmentId), (value) => {
          if (value != null) Queue.offerUnsafe(indexes, value);
        });
        h.registry.set(h.configs(environmentId), { workbenchProtocolVersion: 1 } as ServerConfig);
        const index = yield* Queue.take(h.opened);
        yield* Queue.offer(index.frames, { type: "index", seq: 1, entries: [entry] });
        yield* Queue.take(indexes);
        h.observeThread({ environmentId, threadId }, values);
        const first = yield* Queue.take(h.opened);
        expect(first.input).toEqual({ threadId });
        yield* Queue.offer(first.frames, { type: "snapshot", state: state(10, "Initial") });
        expect((yield* Queue.take(values)).seq).toBe(10);

        yield* Queue.offer(first.frames, { type: "delta", threadId, seq: 12 });
        const restarted = yield* Queue.take(h.opened);
        yield* Deferred.await(first.stopped);
        yield* Queue.offer(restarted.frames, { type: "delta", threadId, seq: 13 });
        yield* Queue.offer(restarted.frames, { type: "snapshot", state: state(12, "Recovered") });
        expect(yield* Queue.take(values)).toEqual(state(12, "Recovered"));
        yield* Queue.offer(restarted.frames, { type: "delta", threadId, seq: 13 });
        expect((yield* Queue.take(values)).seq).toBe(13);

        yield* h.reconnect();
        const reopened = [yield* Queue.take(h.opened), yield* Queue.take(h.opened)];
        const newIndex = reopened.find(({ input }) => input.threadId === undefined);
        const newThread = reopened.find(({ input }) => input.threadId === threadId);
        if (!newIndex || !newThread) throw new Error("Expected index and detail subscriptions");
        yield* Deferred.await(index.stopped);
        yield* Deferred.await(restarted.stopped);
        yield* Queue.offer(newIndex.frames, { type: "index", seq: 1, entries: [entry] });
        yield* Queue.offer(newThread.frames, {
          type: "snapshot",
          state: { ...state(13, "Recovered"), spec: null },
        });
        expect((yield* Queue.take(values)).spec).toBeNull();
      }).pipe(Effect.scoped),
  );
});
