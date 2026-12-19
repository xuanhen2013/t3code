import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  EventId,
  type ManagedPolicySummary,
  type Attempt,
  type ModelSelection,
  type OrchestrationV2AppThread,
  ProjectId,
  ProviderInstanceId,
  type RuntimeMode,
  type ServerProvider,
  ThreadId,
  type Wave,
} from "@t3tools/contracts";
import type { ProviderInstance } from "@t3tools/provider-core/server/driver";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as WorkspaceFolders from "../workspace/WorkspaceFolders.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as RuntimePolicy from "./RuntimePolicy.ts";
import * as CodexAdapter from "./Adapters/CodexAdapter.ts";
import * as AgentSourceControlEnvironment from "../sourceControl/AgentSourceControlEnvironment.ts";
import * as WorkbenchStore from "../workbench/WorkbenchStore.ts";

const projectId = ProjectId.make("project:runtime-policy");
const providerInstanceId = ProviderInstanceId.make("codex");
const modelSelection = {
  instanceId: providerInstanceId,
  model: "gpt-5.5",
} satisfies ModelSelection;

function makeThread(input: {
  readonly now: DateTime.Utc;
  readonly worktreePath: string | null;
  readonly runtimeMode?: RuntimeMode;
}): OrchestrationV2AppThread {
  const threadId = ThreadId.make("thread:runtime-policy");
  return {
    createdBy: "user",
    creationSource: "web",
    id: threadId,
    projectId,
    title: "Runtime policy",
    providerInstanceId,
    modelSelection,
    runtimeMode: input.runtimeMode ?? "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: input.worktreePath,
    activeProviderThreadId: null,
    lineage: {
      parentThreadId: null,
      relationshipToParent: null,
      rootThreadId: threadId,
    },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
}

const grokInstanceId = ProviderInstanceId.make("grok");
const claudeInstanceId = ProviderInstanceId.make("claudeAgent");
const antigravityInstanceId = ProviderInstanceId.make("antigravity");
const supportedRuntimeModesByInstance = new Map<ProviderInstanceId, ReadonlyArray<RuntimeMode>>([
  [grokInstanceId, ["approval-required", "auto", "full-access"]],
  [antigravityInstanceId, ["approval-required", "auto-accept-edits", "full-access"]],
]);
const providerInstanceFor = (instanceId: ProviderInstanceId) =>
  ({
    driverKind:
      instanceId === claudeInstanceId
        ? "claudeAgent"
        : instanceId === providerInstanceId
          ? "codex"
          : instanceId === antigravityInstanceId
            ? "antigravity"
            : "grok",
    snapshot: {
      getSnapshot: Effect.succeed({
        supportedRuntimeModes: supportedRuntimeModesByInstance.get(instanceId),
      } as ServerProvider),
    },
  }) as ProviderInstance;

const noWorkspace = { folders: [], extraRoots: [] };
const trackedWorkspace = {
  folders: [
    { name: "api", path: "/project-root/api", isGitRepository: true },
    { name: "docs", path: "/elsewhere/docs", isGitRepository: false },
  ],
  extraRoots: ["/elsewhere/docs"],
};

const layerWorkspaceFoldersTest = (onLookup?: () => void) =>
  Layer.succeed(
    WorkspaceFolders.WorkspaceFolders,
    WorkspaceFolders.WorkspaceFolders.of({
      forThread(input) {
        onLookup?.();
        return Effect.succeed(input.worktreePath === null ? trackedWorkspace : noWorkspace);
      },
      submodules: () => Effect.succeed([]),
      list: () => Effect.succeed({ folders: [] }),
      scan: () =>
        Effect.succeed({
          workspaceRoot: "/project-root",
          isGitRepository: false,
          codeWorkspaceFile: null,
          folders: [],
        }),
    }),
  );

function seededProjectStoreLayer(
  trackedFolders: ReadonlyArray<{ readonly name: string; readonly path: string }> = [],
) {
  const database = SqlitePersistence.layerMemory;
  const store = ProjectStore.layer.pipe(Layer.provide(database));
  return Layer.effect(
    ProjectStore.ProjectStoreV2,
    Effect.gen(function* () {
      const projects = yield* ProjectStore.ProjectStoreV2;
      yield* projects.apply({
        sequence: 1,
        eventId: EventId.make("event:runtime-policy:project"),
        type: "project.created",
        aggregateKind: "project",
        aggregateId: projectId,
        occurredAt: "2026-06-21T00:00:00.000Z",
        commandId: null,
        causationEventId: null,
        correlationId: null,
        metadata: {},
        payload: {
          projectId,
          title: "Project",
          workspaceRoot: "/project-root",
          defaultModelSelection: null,
          scripts: [],
          trackedFolders: [...trackedFolders],
          createdAt: "2026-06-21T00:00:00.000Z",
          updatedAt: "2026-06-21T00:00:00.000Z",
        },
      });
      return projects;
    }),
  ).pipe(Layer.provide(store), Layer.provideMerge(database), Layer.orDie);
}

const layerWithPolicy = (
  policy?: ManagedPolicySummary,
  options?: {
    readonly workspaceFolders?: Layer.Layer<WorkspaceFolders.WorkspaceFolders>;
    readonly agentEnvironment?: Layer.Layer<AgentSourceControlEnvironment.AgentSourceControlEnvironment>;
    readonly settings?: Parameters<typeof ServerSettings.layerTest>[0];
    readonly trackedFolders?: ReadonlyArray<{ readonly name: string; readonly path: string }>;
  },
) =>
  RuntimePolicy.layerFromProjectStore.pipe(
    Layer.provide(ServerSettings.layerTest(options?.settings ?? {}, policy)),
    Layer.provide(options?.agentEnvironment ?? AgentSourceControlEnvironment.layerNone),
    Layer.provide(options?.workspaceFolders ?? layerWorkspaceFoldersTest()),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
        getInstance: (instanceId) => Effect.succeed(providerInstanceFor(instanceId)),
        listInstances: Effect.succeed([]),
        listUnavailable: Effect.succeed([]),
        streamChanges: Stream.empty,
        subscribeChanges: Effect.never,
      }),
    ),
    Layer.provide(seededProjectStoreLayer(options?.trackedFolders)),
  );

const layerTest = layerWithPolicy();

it.live("restricts a real Build grant to its worker, model and isolated checkout", () =>
  Effect.gen(function* () {
    const store = yield* WorkbenchStore.WorkbenchStore;
    const parent = ThreadId.make("thread:build-parent");
    const isolatedPath = "/worktrees/build/slice-one";
    const frozen = {
      specRevision: 0,
      blockVersions: {},
      sourceRefs: [],
      artifactIds: [],
      reads: [],
      target: { kind: "spec" as const },
    };
    const participant = {
      model: modelSelection,
      modelIdentity: {
        ...modelSelection,
        driver: "codex",
        confidence: "declared" as const,
      },
      readOnly: "isolated" as const,
    };
    const slice = {
      id: "slice-one",
      title: "Slice one",
      task: "Build an isolated slice",
      dependsOn: [],
      model: modelSelection,
    };
    const seed = (
      suffix: string,
      runtimeMode: RuntimeMode,
      options: {
        startedAt?: string;
        stage?: Attempt["stage"];
        readOnly?: Attempt["readOnly"];
      } = {},
    ) => {
      const child = ThreadId.make(`thread:build-${suffix}`);
      const waveId = `wave:build-${suffix}`;
      return store.transact({ threadId: parent, projectId }, (state) => {
        const wave: Wave = {
          id: waveId,
          specId: state.spec.id,
          parentThreadId: parent,
          kind: "build",
          intent: "Build an isolated slice",
          input: frozen,
          status: "running",
          waitReasons: [],
          publishOutcome: "none",
          revision: 1,
          round: 1,
          budget: { maxAttempts: 4, maxRounds: 1, timeoutMs: 60000 },
          createdAt: state.at,
          updatedAt: state.at,
          build: {
            slices: [slice],
            challenge: modelSelection,
            candidates: [],
            gate: { command: { executable: "node", args: [] }, status: "pending" },
            fixRound: 0,
            maxAutoFixRounds: 0,
          },
        };
        const attempt: Attempt = {
          id: `attempt:${suffix}`,
          waveId,
          slotId: "slice-one",
          generation: 1,
          round: 1,
          input: frozen,
          stage: options.stage ?? "slice",
          model: modelSelection,
          childThreadId: child,
          status: "running",
          readOnly: options.readOnly ?? "isolated",
          worktreePath: isolatedPath,
          ...(options.startedAt === undefined ? {} : { startedAt: options.startedAt }),
        };
        return {
          wave,
          attempts: [attempt],
          context: {
            cwd: "/project-root",
            packet: "Frozen Build input",
            human: true,
            skills: [],
            grant: { runtimeMode, interactionMode: "default", tools: ["t3_spec_read"] },
            build: {
              checkout: {
                canonicalRepoRoot: "/project-root",
                parentCheckoutPath: "/project-root",
                branch: "main",
                baseHeadSha: "a".repeat(40),
              },
              slices: [slice],
              participants: [participant],
              reviewer: participant,
              stamps: {},
              fingerprints: [],
              findings: [],
            },
          },
        };
      });
    };

    yield* seed("limited", "auto-accept-edits");
    yield* seed("full", "full-access");
    yield* seed("expired", "full-access", { startedAt: "2000-01-01T00:00:00.000Z" });
    yield* seed("wrong-stage", "auto-accept-edits", { stage: "audit" });
    yield* seed("wrong-access", "auto-accept-edits", { readOnly: "no_tools" });
    const now = yield* DateTime.now;
    const thread = {
      ...makeThread({ now, worktreePath: isolatedPath, runtimeMode: "auto-accept-edits" }),
      id: ThreadId.make("thread:build-limited"),
      lineage: {
        rootThreadId: parent,
        parentThreadId: parent,
        relationshipToParent: "subagent" as const,
        workbenchWorker: true,
      },
    };
    const grant = yield* store.grant(thread.id);
    assert.equal(grant?.attempt.stage, "slice");
    assert.equal(grant?.attempt.worktreePath, isolatedPath);
    assert.equal(yield* store.grant(ThreadId.make("thread:build-expired")), null);

    yield* Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      for (const worker of [
        thread,
        { ...thread, id: ThreadId.make("thread:build-full"), runtimeMode: "full-access" as const },
      ]) {
        const resolved = yield* policy.resolve({ thread: worker, modelSelection });
        assert.equal(resolved.cwd, isolatedPath);
        assert.deepEqual(resolved.workspace?.extraRoots ?? [], []);
        const turn = yield* CodexAdapter.buildCodexTurnStartParams({
          nativeThreadId: "native-build-worker",
          codexInput: [{ type: "text", text: "build" }],
          runtimePolicy: resolved,
          modelSelection,
        });
        assert.equal(turn.cwd, isolatedPath);
        assert.equal(turn.sandboxPolicy?.type, "workspaceWrite");
        if (turn.sandboxPolicy?.type === "workspaceWrite") {
          assert.deepEqual(
            (turn.sandboxPolicy.writableRoots ?? []).filter((root) => root !== isolatedPath),
            [],
          );
          assert.isTrue(turn.sandboxPolicy.excludeSlashTmp);
          assert.isTrue(turn.sandboxPolicy.excludeTmpdirEnvVar);
        }
      }
      const siblingModel = { ...modelSelection, model: "other-model" };
      for (const request of [
        { thread: { ...thread, id: ThreadId.make("thread:build-unknown") }, modelSelection },
        { thread: { ...thread, id: ThreadId.make("thread:build-expired") }, modelSelection },
        { thread: { ...thread, id: ThreadId.make("thread:build-wrong-stage") }, modelSelection },
        { thread: { ...thread, id: ThreadId.make("thread:build-wrong-access") }, modelSelection },
        { thread: { ...thread, worktreePath: "/worktrees/build/slice-two" }, modelSelection },
        {
          thread: { ...thread, lineage: { ...thread.lineage, parentThreadId: thread.id } },
          modelSelection,
        },
        { thread: { ...thread, modelSelection: siblingModel }, modelSelection: siblingModel },
        { thread: { ...thread, modelSelection: siblingModel }, modelSelection },
        { thread: { ...thread, providerInstanceId: grokInstanceId }, modelSelection },
        { thread: { ...thread, runtimeMode: "full-access" as const }, modelSelection },
      ]) {
        const error = yield* policy.resolve(request).pipe(Effect.flip);
        assert.equal(error._tag, "RuntimePolicyResolveError");
      }
    }).pipe(
      Effect.provide(
        layerWithPolicy().pipe(Layer.provide(Layer.succeed(WorkbenchStore.WorkbenchStore, store))),
      ),
    );
  }).pipe(
    Effect.provide(WorkbenchStore.layer),
    Effect.scoped,
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-build-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
      ),
    ),
  ),
);

it.effect(
  "limits workbench workers to supported read-only providers in approval-required mode",
  () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const base = makeThread({
        now: yield* DateTime.now,
        worktreePath: "/workspace",
        runtimeMode: "approval-required",
      });
      const worker = { ...base, lineage: { ...base.lineage, workbenchWorker: true } };
      const codex = yield* policy.resolve({ thread: worker, modelSelection });
      assert.include(codex, {
        runtimeMode: "approval-required",
        workbenchReadOnly: true,
        approvalPolicy: "never",
      });
      assert.deepEqual(codex.sandboxPolicy, { type: "readOnly" });
      const gemini = { instanceId: antigravityInstanceId, model: "gemini-test" };
      const acp = yield* policy.resolve({
        thread: { ...worker, providerInstanceId: gemini.instanceId, modelSelection: gemini },
        modelSelection: gemini,
      });
      assert.include(acp, {
        runtimeMode: "approval-required",
        workbenchReadOnly: true,
        approvalPolicy: "never",
      });
      assert.deepEqual(acp.sandboxPolicy, { type: "readOnly" });
      const claudeSelection = { instanceId: claudeInstanceId, model: "claude-sonnet" };
      const claude = yield* policy.resolve({
        thread: {
          ...worker,
          providerInstanceId: claudeInstanceId,
          modelSelection: claudeSelection,
        },
        modelSelection: claudeSelection,
      });
      assert.deepEqual(claude.sandboxPolicy, { type: "readOnly", access: { type: "fullAccess" } });
      const unsupported = { instanceId: grokInstanceId, model: "grok" };
      for (const thread of [
        { ...worker, runtimeMode: "full-access" as const },
        { ...worker, providerInstanceId: grokInstanceId, modelSelection: unsupported },
      ]) {
        const error = yield* policy
          .resolve({ thread, modelSelection: thread.modelSelection })
          .pipe(Effect.flip);
        assert.equal(error._tag, "RuntimePolicyResolveError");
      }
    }).pipe(Effect.provide(layerTest)),
);

// The real folder resolution over a recorded task folder, for a project that tracks `/tracked/api`.
const layerTaskFolderDb = seededProjectStoreLayer([{ name: "api", path: "/tracked/api" }]);
const layerTaskFolderStore = TaskFolderStore.layer.pipe(
  Layer.provide(layerTaskFolderDb),
  Layer.provide(NodeServices.layer),
);
const layerRealGitDriver = GitVcsDriver.layer.pipe(
  Layer.provide(VcsProcess.layer),
  Layer.provide(
    ServerConfig.layerTest(process.cwd(), { prefix: "runtime-policy-" }).pipe(
      Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    ),
  ),
);
const layerTaskFolderPolicy = layerWithPolicy(undefined, {
  trackedFolders: [{ name: "api", path: "/tracked/api" }],
  workspaceFolders: WorkspaceFolders.layer.pipe(
    Layer.provide(Layer.mergeAll(layerTaskFolderStore, layerRealGitDriver, layerTaskFolderDb)),
    Layer.provide(NodeServices.layer),
    Layer.orDie,
  ),
}).pipe(Layer.provideMerge(layerTaskFolderStore));

it.effect("resolves the checkpoint root without walking the workspace until turn start", () => {
  let lookups = 0;
  const workspaceFolders = layerWorkspaceFoldersTest(() => {
    lookups++;
  });
  return Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
    assert.equal(lookups, 0);
    assert.equal(checkpoint.cwd, "/project-root");
    assert.isUndefined(checkpoint.workspace);
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.equal(lookups, 1);
    assert.equal(turn.cwd, checkpoint.cwd);
    assert.deepEqual(turn.workspace, trackedWorkspace);
  }).pipe(Effect.provide(layerWithPolicy(undefined, { workspaceFolders })));
});

it.effect(
  "hands a turn its checkout's forge variables, kept secret until an adapter reads them",
  () => {
    const checkouts: Array<string> = [];
    const agentEnvironment = Layer.succeed(
      AgentSourceControlEnvironment.AgentSourceControlEnvironment,
      AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
        forCheckout: (cwd) =>
          Effect.sync(() => {
            checkouts.push(cwd);
            return { GH_TOKEN: Redacted.make("work-token") };
          }),
      }),
    );
    return Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
      const checkpoint = yield* policy.resolve({ thread, modelSelection, includeWorkspace: false });
      assert.isUndefined(checkpoint.environment);
      const turn = yield* policy.resolve({ thread, modelSelection });
      assert.deepEqual(checkouts, ["/project-root"]);
      assert.notInclude(JSON.stringify(turn), "work-token");
      assert.deepEqual(ProviderAdapter.runtimePolicyEnvironment(turn), { GH_TOKEN: "work-token" });
    }).pipe(Effect.provide(layerWithPolicy(undefined, { agentEnvironment })));
  },
);

it.effect("leaves a provider instance's own GitHub token in charge of its agents", () =>
  Effect.gen(function* () {
    const policy = yield* RuntimePolicy.RuntimePolicyV2;
    const thread = makeThread({ now: yield* DateTime.now, worktreePath: null });
    const turn = yield* policy.resolve({ thread, modelSelection });
    assert.isUndefined(turn.environment);
  }).pipe(
    Effect.provide(
      layerWithPolicy(undefined, {
        agentEnvironment: Layer.succeed(
          AgentSourceControlEnvironment.AgentSourceControlEnvironment,
          AgentSourceControlEnvironment.AgentSourceControlEnvironment.of({
            forCheckout: Effect.fn("test.forCheckout")(function* () {
              return yield* Effect.succeed({ GH_TOKEN: Redacted.make("work-token") });
            }),
          }),
        ),
        settings: {
          providerInstances: {
            [modelSelection.instanceId]: {
              driver: "codex",
              environment: [{ name: "GH_TOKEN", value: "instance-token", sensitive: true }],
            },
          },
        },
      }),
    ),
  ),
);

it.layer(layerTest)("RuntimePolicyV2", (it) => {
  it.effect("runs a mode the provider does not offer in Supervised", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const modeFor = (instanceId: ProviderInstanceId, runtimeMode: RuntimeMode) =>
        policy
          .resolve({
            thread: makeThread({ now, worktreePath: null, runtimeMode }),
            modelSelection: { instanceId, model: "test-model" },
          })
          .pipe(Effect.map((resolved) => resolved.runtimeMode));

      assert.equal(yield* modeFor(grokInstanceId, "auto-accept-edits"), "approval-required");
      assert.equal(yield* modeFor(grokInstanceId, "auto"), "auto");
      assert.equal(yield* modeFor(grokInstanceId, "full-access"), "full-access");
      assert.equal(yield* modeFor(providerInstanceId, "auto-accept-edits"), "auto-accept-edits");
    }),
  );
});

it.layer(layerTaskFolderPolicy)("RuntimePolicyV2 in a task folder", (it) => {
  it.effect("reaches the task folder's worktrees, never the checkouts they were made from", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const taskFolders = yield* TaskFolderStore.TaskFolderStore;
      const worktreePath = "/worktrees/task/project-root";
      yield* taskFolders.put({
        root: "/worktrees/task",
        projectId,
        projectRoot: "/project-root",
        anchor: "/",
        projectPath: worktreePath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: "/tracked/api",
            worktreePath: "/worktrees/task/tracked/api",
            name: "api",
          },
        ],
      });

      const { workspace } = yield* policy.resolve({
        thread: makeThread({ now: yield* DateTime.now, worktreePath }),
        modelSelection,
      });

      assert.deepEqual(
        { folders: workspace?.folders.map((folder) => folder.path), roots: workspace?.extraRoots },
        { folders: ["/worktrees/task/tracked/api"], roots: ["/worktrees/task/tracked/api"] },
      );
    }),
  );
});

it.layer(
  layerWithPolicy({
    organization: "Example Corp",
    lockedSettings: [],
    limits: { maxRuntimeMode: "auto-accept-edits" },
  }),
)("RuntimePolicyV2 under a runtime mode ceiling", (it) => {
  it.effect("refuses to start a turn above the ceiling, such as one resumed after a restart", () =>
    Effect.gen(function* () {
      const policy = yield* RuntimePolicy.RuntimePolicyV2;
      const now = yield* DateTime.now;
      const resolve = (runtimeMode: RuntimeMode) =>
        policy.resolve({
          thread: makeThread({ now, worktreePath: "/work", runtimeMode }),
          modelSelection,
        });

      const refused = yield* resolve("full-access").pipe(Effect.flip);
      assert.equal(refused._tag, "RuntimePolicyAboveCeilingError");
      assert.equal(
        refused.message,
        "Example Corp limits threads to Auto-accept edits. Switch this thread's mode to continue.",
      );
      const allowed = yield* resolve("auto-accept-edits");
      assert.equal(allowed.runtimeMode, "auto-accept-edits");
      assert.equal(allowed.maxRuntimeMode, "auto-accept-edits");
    }),
  );
});
