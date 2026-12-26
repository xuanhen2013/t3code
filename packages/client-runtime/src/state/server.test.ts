import { type AuthEnvironmentScope } from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import { type ServerConfig, type ServerConfigStreamEvent } from "@t3tools/contracts/server";
import { type ThreadMemoryEvent, type ThreadMemorySnapshot } from "@t3tools/contracts/threadMemory";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import * as RpcClientError from "effect/rpc/RpcClientError";
import * as Socket from "effect/socket/Socket";

import {
  diagnosticsHistorySinceTimestamp,
  createServerEnvironmentAtoms,
  hydrateUsageSummary,
  isLegacyUpdateHandoffLoss,
  matchesServerUpdateReadyEvent,
  mergeIncrementalDiagnosticsBuckets,
  nudgeReconnectDuringUpdateRestart,
  resolveServerUpdateProgressResult,
  serverUpdateStateAtom,
  splitMoreInfoLink,
  validateServerUpdateReadyEvent,
  waitForDesktopUpdateTarget,
} from "./server.ts";
import {
  recordFetchedWorkspaceSnapshot,
  resolveServerConfigValue,
  withFetchedWorkspaceSnapshots,
} from "./environmentServers.ts";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import * as RpcHttp from "../rpc/http.ts";
import type { RpcSession } from "../rpc/session.ts";
import * as EnvironmentServers from "./environmentServers.ts";

const CONFIG = {
  availableEditors: [],
  issues: [],
  keybindings: {},
  keybindingsConfigPath: null,
  observability: null,
  providers: [],
  settings: {},
  environment: { capabilities: { environmentThemes: true } },
} as unknown as ServerConfig;

const snapshotEvent = (config: ServerConfig): ServerConfigStreamEvent => ({
  version: 1,
  type: "snapshot",
  config,
});

const ENVIRONMENT_ID = EnvironmentId.make("environment-1");

const MEMORY_TARGET = new PrimaryConnectionTarget({
  environmentId: ENVIRONMENT_ID,
  label: "Memory environment",
  httpBaseUrl: "https://memory.example.test",
  wsBaseUrl: "wss://memory.example.test",
});
const MEMORY_INPUT = { threadId: ThreadId.make("thread-1") };
const memorySnapshot = (revision: number): ThreadMemorySnapshot => ({
  revision,
  blocks: [],
  canUndo: false,
});

const makeThreadMemoryHarness = Effect.fn("TestThreadMemory.makeHarness")(function* (
  client: RpcSession["client"],
  scopes: ReadonlyArray<AuthEnvironmentScope> = ["orchestration:read"],
) {
  const session = { client, closed: Effect.never } as unknown as RpcSession;
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: MEMORY_TARGET,
    state: yield* SubscriptionRef.make<SupervisorConnectionState>({
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    }),
    session: yield* SubscriptionRef.make(Option.some(session)),
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(
      Option.some({
        environmentId: ENVIRONMENT_ID,
        label: MEMORY_TARGET.label,
        httpBaseUrl: "https://memory.example.test",
        socketUrl: "wss://memory.example.test/ws",
        httpAuthorization: { _tag: "Bearer" as const, token: "test-token" },
        target: MEMORY_TARGET,
      }),
    ),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _id,
    stream,
  ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisor.state),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const environmentServers = EnvironmentServers.EnvironmentServers.of({
    projection: () => Stream.succeed(Option.none()),
    workspaceSnapshots: () => Stream.succeed([]),
  } as unknown as EnvironmentServers.EnvironmentServers["Service"]);
  const runtime = Atom.runtime(
    Layer.mergeAll(
      Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
      Layer.succeed(EnvironmentServers.EnvironmentServers, environmentServers),
      Layer.succeed(
        Persistence.EnvironmentCacheStore,
        {} as Persistence.EnvironmentCacheStore["Service"],
      ),
      RpcHttp.layerRemoteHttpClient(() =>
        Promise.resolve(
          Response.json({
            authenticated: true,
            auth: {
              policy: "remote-reachable",
              bootstrapMethods: [],
              sessionMethods: [],
              sessionCookieName: "t3_session",
            },
            scopes,
          }),
        ),
      ),
    ),
  );
  const config = Atom.make<ServerConfig | null>(null);
  const atoms = createServerEnvironmentAtoms(runtime, { initialConfigValueAtom: () => config });
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  return { atoms, config, registry };
});

describe("thread memory", () => {
  it.effect("enables the feature only when the current server advertises it", () =>
    Effect.gen(function* () {
      const { atoms, config, registry } = yield* makeThreadMemoryHarness(
        {} as RpcSession["client"],
      );
      const enabled = atoms.threadMemory.enabledAtom(ENVIRONMENT_ID);
      const unmount = registry.mount(enabled);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));

      expect(registry.get(enabled)).toBe(false);
      registry.set(config, CONFIG);
      expect(registry.get(enabled)).toBe(false);
      registry.set(config, { ...CONFIG, nativeCollaboration: true });
      expect(registry.get(enabled)).toBe(true);
      registry.set(config, { ...CONFIG, nativeCollaboration: false });
      expect(registry.get(enabled)).toBe(false);
    }),
  );

  it.effect(
    "shares a snapshot stream, refreshes newer revisions, and closes after its last reader",
    () =>
      Effect.gen(function* () {
        const events = yield* Queue.unbounded<ThreadMemoryEvent>();
        const detached = yield* Deferred.make<void>();
        const firstSnapshot = yield* Deferred.make<void>();
        const lastSnapshot = yield* Deferred.make<void>();
        const reads: Array<{ readonly threadId: typeof MEMORY_INPUT.threadId }> = [];
        let subscriptions = 0;
        const client = {
          [WS_METHODS.threadMemorySubscribe]: () => {
            subscriptions += 1;
            return Stream.fromQueue(events).pipe(
              Stream.ensuring(Deferred.succeed(detached, undefined)),
            );
          },
          [WS_METHODS.threadMemoryGet]: (input: typeof MEMORY_INPUT) =>
            Effect.sync(() => {
              reads.push(input);
              return memorySnapshot(reads.length === 1 ? 8 : 9);
            }),
        } as unknown as RpcSession["client"];
        const { atoms, registry } = yield* makeThreadMemoryHarness(client);
        const atom = atoms.threadMemory.subscribe({
          environmentId: ENVIRONMENT_ID,
          input: MEMORY_INPUT,
        });
        const seen: number[] = [];
        const firstUnsubscribe = registry.subscribe(atom, () => {}, { immediate: true });
        const secondUnsubscribe = registry.subscribe(
          atom,
          (result) => {
            if (!AsyncResult.isSuccess(result)) return;
            seen.push(result.value.revision);
            if (result.value.revision === 5) Deferred.doneUnsafe(firstSnapshot, Exit.void);
            if (result.value.revision === 10) Deferred.doneUnsafe(lastSnapshot, Exit.void);
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            firstUnsubscribe();
            secondUnsubscribe();
          }),
        );

        yield* Queue.offer(events, { type: "snapshot", snapshot: memorySnapshot(5) });
        yield* Deferred.await(firstSnapshot);
        firstUnsubscribe();
        yield* Queue.offerAll(events, [
          { type: "revision", revision: 4 },
          { type: "revision", revision: 5 },
          { type: "revision", revision: 6 },
          { type: "revision", revision: 7 },
          { type: "revision", revision: 8 },
          { type: "revision", revision: 9 },
          { type: "snapshot", snapshot: memorySnapshot(10) },
        ]);
        yield* Deferred.await(lastSnapshot);

        expect(subscriptions).toBe(1);
        expect(reads).toEqual([MEMORY_INPUT, MEMORY_INPUT]);
        expect(seen).toEqual([5, 8, 9, 10]);
        secondUnsubscribe();
        yield* Deferred.await(detached);
      }),
  );

  it.effect("allows reads but requires operate permission for updates and exposes conflicts", () =>
    Effect.gen(function* () {
      const calls: unknown[] = [];
      const snapshot = memorySnapshot(4);
      const client = {
        [WS_METHODS.threadMemoryGet]: () => Effect.succeed(snapshot),
        [WS_METHODS.threadMemoryUpdate]: (input: unknown) =>
          Effect.sync(() => {
            calls.push(input);
            return { status: "revision_conflict" as const, snapshot };
          }),
      } as unknown as RpcSession["client"];
      const update = {
        threadId: MEMORY_INPUT.threadId,
        change: { kind: "replace" as const, requestId: "edit-1", expectedRevision: 3, text: "new" },
      };
      const readOnly = yield* makeThreadMemoryHarness(client);
      const query = readOnly.atoms.threadMemory.get({
        environmentId: ENVIRONMENT_ID,
        input: MEMORY_INPUT,
      });
      const unmount = readOnly.registry.mount(query);
      yield* Effect.addFinalizer(() => Effect.sync(unmount));
      expect(
        yield* AtomRegistry.getResult(readOnly.registry, query, { suspendOnWaiting: true }),
      ).toEqual(snapshot);
      const denied = yield* readOnly.atoms.threadMemory.update
        .run(readOnly.registry, { environmentId: ENVIRONMENT_ID, input: update })
        .pipe(Effect.exit);
      expect(Exit.isFailure(denied)).toBe(true);
      if (Exit.isFailure(denied)) {
        expect(Option.getOrNull(Cause.findErrorOption(denied.cause))).toMatchObject({
          requiredScope: "orchestration:operate",
        });
      }
      expect(
        readOnly.registry.get(readOnly.atoms.threadMemory.update.permissionAtom(ENVIRONMENT_ID)),
      ).toBe(false);
      expect(calls).toEqual([]);

      const operator = yield* makeThreadMemoryHarness(client, ["orchestration:operate"]);
      const result = yield* operator.atoms.threadMemory.update.run(operator.registry, {
        environmentId: ENVIRONMENT_ID,
        input: update,
      });
      expect(
        operator.registry.get(operator.atoms.threadMemory.update.permissionAtom(ENVIRONMENT_ID)),
      ).toBe(true);
      expect(result).toEqual({ status: "revision_conflict", snapshot });
      expect(calls).toEqual([update]);
    }),
  );
});

describe("update restart reconnect nudges", () => {
  it.effect("retries a desktop commit that was lost before delivery", () =>
    Effect.gen(function* () {
      const readyEvents =
        yield* Queue.unbounded<Parameters<typeof matchesServerUpdateReadyEvent>[1]>();
      const ready = (serverVersion: string) =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-09-01T00:00:00.000Z",
            environment: { serverVersion },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];
      yield* Queue.offerAll(readyEvents, [ready("0.0.30"), ready("0.0.31")]);
      const retries = yield* Ref.make(0);
      const disconnect = new RpcClientError.RpcClientError({
        reason: new Socket.SocketCloseError({ code: 1006 }),
      });

      const result = yield* waitForDesktopUpdateTarget(
        "0.0.31",
        Queue.take(readyEvents),
        Ref.update(retries, (count) => count + 1).pipe(Effect.andThen(Effect.fail(disconnect))),
      );

      expect(result.payload.environment.serverVersion).toBe("0.0.31");
      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );

  it.effect("retries rejected credentials only while the update restart is in progress", () =>
    Effect.gen(function* () {
      const retries = yield* Ref.make(0);

      yield* nudgeReconnectDuringUpdateRestart({
        stateChanges: Stream.fromIterable([
          { phase: "blocked", lastFailure: { reason: "permission" } },
          {
            phase: "blocked",
            lastFailure: {
              reason: "authentication",
              detail: "The environment credential is invalid.",
            },
          },
          { phase: "blocked", lastFailure: { reason: "configuration" } },
        ]),
        retryNow: Ref.update(retries, (count) => count + 1),
        interval: Duration.zero,
      });

      expect(yield* Ref.get(retries)).toBe(1);
    }),
  );
});

it("keeps a running server update after the screen showing it closes", () => {
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      task();
      return () => {};
    },
  });
  const stateAtom = serverUpdateStateAtom(ENVIRONMENT_ID);
  const running = {
    status: "running",
    stage: "downloading",
    fromVersion: "0.0.30",
    targetVersion: "0.0.31",
  } as const;
  const unmount = registry.mount(stateAtom);
  registry.set(stateAtom, running);
  unmount();

  expect(registry.get(stateAtom)).toEqual(running);
  registry.dispose();
});

describe("server state projection", () => {
  it("only treats a legacy transport interruption as an unacknowledged handoff", () => {
    expect(isLegacyUpdateHandoffLoss(Cause.interrupt(1))).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketCloseError({ code: 1006 }),
          }),
        ),
      ),
    ).toBe(true);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new Socket.SocketOpenError({
              kind: "Unknown",
              cause: new Error("connection refused"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(
      isLegacyUpdateHandoffLoss(
        Cause.fail(
          new RpcClientError.RpcClientError({
            reason: new RpcClientError.RpcClientDefect({
              message: "incompatible protocol",
              cause: new Error("invalid response"),
            }),
          }),
        ),
      ),
    ).toBe(false);
    expect(isLegacyUpdateHandoffLoss(Cause.fail(new Error("Install failed.")))).toBe(false);
  });

  it.effect("resumes after the progress stream disconnects following completion", () => {
    const result = {
      targetVersion: "0.0.31",
      method: "respawn" as const,
    };
    const disconnect = new RpcClientError.RpcClientError({
      reason: new Socket.SocketCloseError({ code: 1006 }),
    });

    return Effect.gen(function* () {
      const resumed = yield* resolveServerUpdateProgressResult(
        result.targetVersion,
        Option.some(result),
        Exit.fail(disconnect),
      );
      expect(resumed).toEqual(result);
    });
  });

  it.effect("correlates launcher outcomes and fails immediately after rollback", () =>
    Effect.gen(function* () {
      const result = {
        targetVersion: "0.0.31",
        method: "boot-service" as const,
        updateId: "update-1",
      };
      const ready = (status: "committed" | "rolled-back") =>
        ({
          version: 1 as const,
          sequence: 1,
          type: "ready" as const,
          payload: {
            at: "2026-08-01T00:00:00.000Z",
            environment: { serverVersion: status === "committed" ? "0.0.31" : "0.0.30" },
            updateOutcome: {
              id: "update-1",
              fromVersion: "0.0.30",
              targetVersion: "0.0.31",
              status,
              ...(status === "rolled-back" ? { reason: "prepared-timeout" } : {}),
            },
          },
        }) as Parameters<typeof matchesServerUpdateReadyEvent>[1];

      expect(matchesServerUpdateReadyEvent(result, ready("committed"))).toBe(true);
      yield* validateServerUpdateReadyEvent(result, ready("committed"));
      const rollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, ready("rolled-back")),
      );
      expect(rollback.message).toBe("prepared-timeout");
      const foreign = ready("rolled-back");
      const foreignRollback = yield* Effect.flip(
        validateServerUpdateReadyEvent(result, {
          ...foreign,
          payload: {
            ...foreign.payload,
            updateOutcome: { ...foreign.payload.updateOutcome!, id: "manual-1" },
          },
        }),
      );
      expect(foreignRollback).toMatchObject({
        status: "failed",
        reason: "The service launcher resumed without committing the requested server version.",
      });
    }),
  );

  it("splits a trailing T3 docs More info link and rejects other or unsafe URLs", () => {
    const url =
      "https://github.com/pingdotgg/t3code/blob/main/docs/user/updating.md#update-refused-old-service-launcher";
    expect(splitMoreInfoLink(`Server update failed: Restart first. More info: ${url}`)).toEqual({
      text: "Server update failed: Restart first.",
      moreInfoUrl: url,
    });
    expect(splitMoreInfoLink("Server update failed: Disk full.")).toEqual({
      text: "Server update failed: Disk full.",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: javascript:alert(1)")).toEqual({
      text: "Failed. More info: javascript:alert(1)",
      moreInfoUrl: null,
    });
    expect(splitMoreInfoLink("Failed. More info: https://example.com/phish")).toEqual({
      text: "Failed. More info: https://example.com/phish",
      moreInfoUrl: null,
    });
    expect(
      splitMoreInfoLink(
        "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      ),
    ).toEqual({
      text: "Failed. More info: https://github.com/pingdotgg/t3code/blob/main/docs/../../evil",
      moreInfoUrl: null,
    });
  });

  it("prefers an active session config over cache until a live event arrives", () => {
    const config = (source: string, serverVersion: string) =>
      ({
        ...CONFIG,
        environment: { serverVersion },
        settings: { source },
      }) as unknown as ServerConfig;
    const cached = config("cache", "0.0.29");
    const staleLive = config("stale-live", "0.0.29");
    const initial = config("session", "0.0.30");
    const live = config("live", "0.0.30");

    expect(
      resolveServerConfigValue(
        {
          config: cached,
          latestEvent: snapshotEvent(cached),
          source: "cache",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: staleLive,
          latestEvent: snapshotEvent(staleLive),
          source: "live",
        },
        initial,
      ),
    ).toBe(initial);
    expect(
      resolveServerConfigValue(
        {
          config: live,
          latestEvent: snapshotEvent(live),
          source: "live",
        },
        initial,
      ),
    ).toBe(live);
  });

  it("merges fetched workspace snapshots only from servers that omit them", () => {
    const claude = ProviderInstanceId.make("claudeAgent");
    const codex = ProviderInstanceId.make("codex");
    const snapshot = (cwd: string, command: string) => ({
      cwd,
      checkedAt: "2026-10-25T00:00:00.000Z",
      slashCommands: [{ name: command }],
      skills: [],
    });
    const provider = (
      instanceId: ProviderInstanceId,
      workspaceSnapshots?: ReadonlyArray<ReturnType<typeof snapshot>>,
      slashCommands: ReadonlyArray<{ readonly name: string }> = [],
    ) =>
      ({
        instanceId,
        enabled: true,
        slashCommands,
        skills: [],
        ...(workspaceSnapshots ? { workspaceSnapshots } : {}),
      }) as unknown as ServerConfig["providers"][number];
    const configWith = (onDemand: boolean, providers: ServerConfig["providers"]) =>
      ({
        ...CONFIG,
        environment: { capabilities: { providerWorkspaceSnapshotsOnDemand: onDemand } },
        providers,
      }) as unknown as ServerConfig;
    const claudeA = snapshot("/a", "claude");
    const record = (
      current: Parameters<typeof recordFetchedWorkspaceSnapshot>[0],
      instanceId: ProviderInstanceId,
      fresh: boolean,
      reply: ServerConfig["providers"],
    ) =>
      recordFetchedWorkspaceSnapshot(
        current,
        { instanceId, cwd: "/a", fresh },
        reply,
        provider(instanceId),
      );

    let fetched = record([], claude, false, [provider(claude, [claudeA])]);
    fetched = record(fetched, codex, false, [provider(codex, [snapshot("/a", "codex")])]);
    const merged = withFetchedWorkspaceSnapshots(
      configWith(true, [provider(claude), provider(codex)]),
      fetched,
    );
    expect(merged.providers[0]?.workspaceSnapshots).toEqual([claudeA]);
    // An unchanged answer keeps the cache, so config readers do not re-render.
    expect(
      record(fetched, claude, false, [
        provider(claude, [JSON.parse(JSON.stringify(claudeA)) as typeof claudeA]),
      ]),
    ).toBe(fetched);

    // Health checks and usage updates leave the snapshot in place.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), checkedAt: "2026-10-25T00:09:00.000Z", usageLimits: {} },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toEqual([claudeA]);

    // New provider-wide commands, such as a live session's, retire the old snapshot.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [provider(claude, undefined, [{ name: "live" }])]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A server rescan that changed the skills retires the snapshot fetched before it.
    expect(
      withFetchedWorkspaceSnapshots(
        configWith(true, [
          { ...provider(claude), workspaceRescannedAt: "2026-10-25T00:09:00.000Z" },
        ] as unknown as ServerConfig["providers"]),
        fetched,
      ).providers[0]?.workspaceSnapshots,
    ).toBeUndefined();

    // A catalog digest stands for the lists: loading them keeps the snapshot, a new digest retires it.
    const digested = (catalogDigest: string, slashCommands: ReadonlyArray<{ name: string }> = []) =>
      ({ ...provider(claude, undefined, slashCommands), catalogDigest }) as ReturnType<
        typeof provider
      >;
    const fetchedByDigest = recordFetchedWorkspaceSnapshot(
      [],
      { instanceId: claude, cwd: "/a", fresh: false },
      [provider(claude, [claudeA])],
      digested("d1"),
    );
    const snapshotsFor = (current: ReturnType<typeof provider>) =>
      withFetchedWorkspaceSnapshots(configWith(true, [current]), fetchedByDigest).providers[0]
        ?.workspaceSnapshots;
    expect(snapshotsFor(digested("d1", [{ name: "loaded" }]))).toEqual([claudeA]);
    expect(snapshotsFor(digested("d2"))).toBeUndefined();

    // Older servers send every snapshot and every drop; their config stands.
    const legacy = configWith(false, [provider(claude)]);
    expect(withFetchedWorkspaceSnapshots(legacy, fetched)).toBe(legacy);

    // A fresh scan drops the cwd's other provider snapshots, as the server does.
    expect(record(fetched, claude, true, [])).toEqual([]);
  });
});

describe("resource telemetry history", () => {
  it("requests full history after a read with no retained samples so recovered samples backfill", () => {
    const lastBucketStartMs = Date.parse("2026-06-17T12:00:50.000Z");
    const previous = (retainedSampleCount: number) =>
      Option.some({
        windowMs: 60_000,
        bucketMs: 10_000,
        retainedSampleCount,
        buckets: [{ startedAt: DateTime.makeUnsafe(lastBucketStartMs) }],
      });
    expect(diagnosticsHistorySinceTimestamp(previous(0), {})).toBeUndefined();
    expect(diagnosticsHistorySinceTimestamp(previous(3), {})).toBe(lastBucketStartMs);
  });

  it("rejects incremental merge when windowStartMs cuts through a retained bucket without replacement", () => {
    const baseMs = Date.parse("2026-06-17T12:00:00.000Z");
    const bucket = (startOffsetMs: number, endOffsetMs: number, avgCpuPercent: number) => ({
      startedAt: DateTime.makeUnsafe(baseMs + startOffsetMs),
      endedAt: DateTime.makeUnsafe(baseMs + endOffsetMs),
      avgCpuPercent,
    });
    const merged = mergeIncrementalDiagnosticsBuckets(
      Option.some({
        windowMs: 30_000,
        bucketMs: 10_000,
        buckets: [bucket(0, 10_000, 10), bucket(10_000, 20_000, 50), bucket(20_000, 30_000, 30)],
      }),
      {
        readAt: DateTime.makeUnsafe(baseMs + 42_000),
        windowMs: 30_000,
        bucketMs: 10_000,
        incremental: true,
        buckets: [
          bucket(20_000, 30_000, 30),
          bucket(30_000, 40_000, 40),
          bucket(40_000, 42_000, 42),
        ],
      },
    );
    expect(merged).toBeNull();
  });
});

describe("usage summary revision deduplication", () => {
  it("hydrateUsageSummary reuses cached buckets only when notModified matches base.revision", () => {
    const bucket = {
      day: UsageDay.make("2026-08-01"),
      provider: "claude" as const,
      model: "claude-fable-5",
      totals: {
        uncachedInputTokens: 10,
        cachedInputTokens: 0,
        cacheCreationTokens: 0,
        outputTokens: 5,
        reasoningTokens: 0,
      },
      costUsd: 0.01,
      cacheSavingsUsd: 0,
      costSource: "modelPriced" as const,
      records: 1,
      unpricedRecords: 0,
      sessions: 1,
    };
    const base: UsageSummary = {
      contractVersion: 6,
      readAt: "2026-08-01T10:00:00.000Z",
      timeZone: "UTC",
      sinceDay: UsageDay.make("2026-08-01"),
      untilDay: UsageDay.make("2026-08-01"),
      buckets: [bucket],
      sources: [],
      pricing: {
        status: "fresh",
        source: "litellm",
        fetchedAt: "2026-08-01T09:00:00.000Z",
        knownModels: 1,
      },
      scanDurationMs: 10,
      revision: "rev-2",
    };

    // Matching revision hydrates cached buckets and strips notModified.
    const matched = hydrateUsageSummary(
      { ...base, buckets: [], revision: "rev-2", notModified: true },
      base,
    );
    expect(matched.buckets).toEqual([bucket]);
    expect(matched.notModified).toBeUndefined();

    // Mismatched revision must NOT attach base's buckets from a different revision.
    const mismatchedReply: UsageSummary = {
      ...base,
      buckets: [],
      revision: "rev-1",
      notModified: true,
    };
    expect(hydrateUsageSummary(mismatchedReply, base)).toBe(mismatchedReply);

    // Null base or missing revision returns the reply unchanged.
    expect(hydrateUsageSummary(mismatchedReply, null)).toBe(mismatchedReply);
    const { revision: _ignoredRevision, ...baseWithoutRevision } = base;
    const missingRevisionReply: UsageSummary = {
      ...baseWithoutRevision,
      buckets: [],
      notModified: true,
    };
    expect(hydrateUsageSummary(missingRevisionReply, baseWithoutRevision)).toBe(
      missingRevisionReply,
    );
  });
});
