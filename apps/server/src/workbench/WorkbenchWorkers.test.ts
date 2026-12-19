// oxlint-disable-next-line effecttsgo/node-builtin-import -- The fixture exercises real Git commits in a temporary repository.
import * as NodeChildProcess from "node:child_process";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProjectId,
  ProviderInstanceId,
  RunId,
  ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { makeThread } from "../../testkit/PersistenceFixtures.ts";
import { DispatchModeLimit } from "../orchestration-v2/DispatchModeLimit.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadLaunch from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { startWave } from "./WorkbenchEngine.ts";
import * as WorkbenchStore from "./WorkbenchStore.ts";
import * as WorkbenchWorkers from "./WorkbenchWorkers.ts";

const decodeProvider = Schema.decodeUnknownSync(ServerProvider);
const fixtureGit = (cwd: string, ...args: readonly string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    [
      "-c",
      "commit.gpgsign=false",
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.test",
      ...args,
    ],
    {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" },
    },
  ).trimEnd();

it.live("reads the actual Git worktree or fixed commit range for a diff audit", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const repo = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-workbench-diff-" }),
    );
    yield* Effect.sync(() => fixtureGit(repo, "init", "-q", "-b", "main"));
    yield* fs.writeFileString(path.join(repo, "code.txt"), "base\n");
    const unborn = yield* WorkbenchWorkers.readDiff(repo, { kind: "diff" });
    expect(unborn.target).toEqual({ kind: "diff" });
    expect(unborn.body).toContain("+base\n");
    yield* Effect.sync(() => fixtureGit(repo, "add", "code.txt"));
    yield* Effect.sync(() => fixtureGit(repo, "commit", "-qm", "base"));
    const baseSha = yield* Effect.sync(() => fixtureGit(repo, "rev-parse", "HEAD"));
    yield* fs.writeFileString(path.join(repo, "code.txt"), "committed\n");
    yield* Effect.sync(() => fixtureGit(repo, "commit", "-qam", "change"));
    const headSha = yield* Effect.sync(() => fixtureGit(repo, "rev-parse", "HEAD"));
    yield* fs.writeFileString(path.join(repo, ".git", "info", "exclude"), "ignored.txt\n");
    yield* fs.writeFileString(path.join(repo, "ignored.txt"), "not for review\n");
    yield* fs.writeFileString(path.join(repo, "--new file.txt"), "new contents\n");
    const added = yield* WorkbenchWorkers.readDiff(repo, { kind: "diff" });
    expect(added.body).toContain("new file mode");
    expect(added.body).toContain("+++ b/--new file.txt");
    expect(added.body).toContain("+new contents\n");
    expect(added.body).not.toContain("not for review");
    yield* fs.writeFileString(path.join(repo, "code.txt"), "working tree\n");

    const working = yield* WorkbenchWorkers.readDiff(repo, { kind: "diff" });
    expect(working.target.baseSha).toBe(headSha);
    expect(working.body).toContain("-committed");
    expect(working.body).toContain("+working tree");
    expect(working.body).toContain("+new contents\n");
    const clientTarget = { kind: "diff" as const, baseSha, headSha, body: "FORGED CLIENT DIFF" };
    const fixed = yield* WorkbenchWorkers.readDiff(repo, clientTarget);
    expect(fixed.target).toMatchObject({ baseSha, headSha });
    expect(fixed.body).toContain("-base");
    expect(fixed.body).toContain("+committed");
    expect(fixed.body).not.toContain("working tree");
    expect(fixed.body).not.toContain("FORGED CLIENT DIFF");
    expect(fixed.body).not.toContain("new contents");
    yield* fs.writeFile(path.join(repo, "binary"), new Uint8Array(160 * 1024));
    const binary = yield* WorkbenchWorkers.readDiff(repo, { kind: "diff" });
    expect(binary.body).toContain("Binary files");
    expect(binary.body).not.toContain("\0");
    for (const name of ["one.txt", "two.txt"])
      yield* fs.writeFileString(path.join(repo, name), "界".repeat(22_000));
    expect(
      yield* WorkbenchWorkers.readDiff(repo, { kind: "diff" }).pipe(Effect.flip),
    ).toMatchObject({ code: "invalid_request", message: expect.stringContaining("128 KiB") });
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("refuses a worker's own mode selection and retains managed and dispatch ceilings", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:workbench-mode");
    const projectId = ProjectId.make("project:workbench-mode");
    const instanceId = ProviderInstanceId.make("codex");
    const model = { instanceId, model: "gpt-6" };
    const parent = makeThread(threadId, DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"), {
      projectId,
      modelSelection: model,
      providerInstanceId: instanceId,
      runtimeMode: "full-access",
      worktreePath: "/home/user/repo",
    });
    const provider = decodeProvider({
      instanceId,
      driver: "codex",
      enabled: true,
      installed: true,
      version: null,
      status: "ready",
      auth: { status: "authenticated" },
      checkedAt: "2026-11-01T00:00:00.000Z",
      supportedRuntimeModes: ["approval-required", "full-access"],
      models: [{ slug: model.model, name: model.model, isCustom: false, capabilities: null }],
      slashCommands: [],
      skills: [],
    });
    const google = decodeProvider({
      ...provider,
      driver: "antigravity",
      instanceId: "antigravity_ios",
      models: [{ slug: "gemini-4-carbon", name: "Gemini", isCustom: false, capabilities: null }],
    });
    const workers = yield* WorkbenchWorkers.make.pipe(
      Effect.provideService(ServerSettings.ServerSettingsService, {
        getSettings: Effect.succeed({
          ...DEFAULT_SERVER_SETTINGS,
          workbenchPreferences: {
            ...DEFAULT_SERVER_SETTINGS.workbenchPreferences,
            models: {
              ...DEFAULT_SERVER_SETTINGS.workbenchPreferences.models,
              execute: { instanceId: ProviderInstanceId.make("pi"), model: "build-only" },
            },
          },
        }),
        managedPolicy: {
          organization: "Example Corp",
          lockedSettings: [],
          limits: { maxRuntimeMode: "auto-accept-edits" },
        },
      } as unknown as ServerSettings.ServerSettingsService["Service"]),
      Effect.provideService(ProviderRegistry.ProviderRegistry, {
        getProviders: Effect.succeed([provider, google]),
      } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
      Effect.provideService(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
        list: () => Effect.succeed([instanceId, google.instanceId]),
      } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
      Effect.provideService(
        ThreadManagement.ThreadManagementService,
        {} as ThreadManagement.ThreadManagementService["Service"],
      ),
      Effect.provideService(
        ThreadLaunch.ThreadLaunchService,
        {} as ThreadLaunch.ThreadLaunchService["Service"],
      ),
      Effect.provideService(
        ProjectService.ProjectService,
        {} as ProjectService.ProjectService["Service"],
      ),
      Effect.provideService(
        WorkbenchStore.WorkbenchStore,
        {} as WorkbenchStore.WorkbenchStore["Service"],
      ),
    );
    const input = { threadId, requestId: "probe", kind: "probe" as const, intent: "Inspect" };
    const limit = { runtimeMode: "auto" as const, interactionMode: "plan" as const };
    const unsafe = yield* workers
      .prepare(
        parent,
        {
          ...input,
          overrides: {
            participants: [{ ...model, options: [{ id: "_t3/session-mode", value: "yolo" }] }],
          },
        },
        false,
      )
      .pipe(Effect.provideService(DispatchModeLimit, limit), Effect.flip);
    expect(unsafe).toMatchObject({ code: "forbidden" });
    const safe = yield* workers
      .prepare(parent, { ...input, overrides: { participants: [model] } }, false)
      .pipe(Effect.provideService(DispatchModeLimit, limit));
    expect(safe.context.grant).toMatchObject({
      runtimeMode: "auto-accept-edits",
      interactionMode: "plan",
    });
    expect(safe.participants[0]).toMatchObject({ model, readOnly: "codex_sandbox" });
    const council = yield* workers
      .prepare(
        parent,
        {
          ...input,
          kind: "council",
          overrides: { requireDiversity: true },
        },
        true,
      )
      .pipe(Effect.provideService(DispatchModeLimit, limit));
    expect(council.participants).toMatchObject([
      { model, modelIdentity: { publisher: "openai" }, readOnly: "codex_sandbox" },
      {
        model: { instanceId: "antigravity_ios", model: "gemini-4-carbon" },
        modelIdentity: { publisher: "google" },
        readOnly: "acp_readonly",
      },
    ]);
    expect(council.diversityUnverified).toBeUndefined();

    const slice = { id: "one", title: "One", task: "Implement", dependsOn: [], model };
    const build = {
      ...input,
      kind: "build" as const,
      overrides: { challenge: { instanceId: google.instanceId, model: "gemini-4-carbon" } },
    };
    const editingLimit = { runtimeMode: "auto" as const, interactionMode: "default" as const };
    const prepared = yield* workers
      .prepareBuild(parent, build, true, [slice])
      .pipe(Effect.provideService(DispatchModeLimit, editingLimit));
    expect(prepared.participants).toMatchObject([
      { model, modelIdentity: { publisher: "openai" }, readOnly: "isolated" },
    ]);
    expect(prepared.reviewer).toMatchObject({
      model: build.overrides.challenge,
      modelIdentity: { publisher: "google" },
      readOnly: "acp_readonly",
    });
    const sameModel = yield* workers
      .prepareBuild(parent, { ...build, overrides: { challenge: model } }, true, [slice])
      .pipe(Effect.provideService(DispatchModeLimit, editingLimit), Effect.flip);
    expect(sameModel).toMatchObject({ code: "unavailable" });
    const planOnly = yield* workers
      .prepareBuild(parent, build, true, [slice])
      .pipe(Effect.provideService(DispatchModeLimit, limit), Effect.flip);
    expect(planOnly).toMatchObject({ code: "forbidden" });
  }),
);

it.effect(
  "authorizes explicit skills per provider and workspace without dispatching habits as skills",
  () =>
    Effect.gen(function* () {
      const threadId = ThreadId.make("thread:workbench-skills");
      const projectId = ProjectId.make("project:workbench-skills");
      const instanceId = ProviderInstanceId.make("codex");
      const otherId = ProviderInstanceId.make("other-codex");
      const model = { instanceId, model: "gpt-6" };
      const cwd = "/home/user/repo";
      const now = "2026-11-01T00:00:00.000Z";
      const parent = makeThread(threadId, DateTime.makeUnsafe(now), {
        projectId,
        modelSelection: model,
        providerInstanceId: instanceId,
        runtimeMode: "approval-required",
        worktreePath: cwd,
      });
      const baseProvider = decodeProvider({
        instanceId,
        driver: "codex",
        enabled: true,
        installed: true,
        version: null,
        status: "ready",
        auth: { status: "authenticated" },
        checkedAt: now,
        supportedRuntimeModes: ["approval-required"],
        models: [{ slug: model.model, name: model.model, isCustom: false, capabilities: null }],
        slashCommands: [],
        skills: [],
      });
      const skill = { name: "verified", path: "/repo/verified/SKILL.md", enabled: true };
      const snapshot = (
        directory: string,
        value: typeof skill & { userInvocationOnly?: boolean } = skill,
      ) => ({
        cwd: directory,
        checkedAt: now,
        slashCommands: [],
        skills: [value],
      });
      const validProvider = { ...baseProvider, workspaceSnapshots: [snapshot(cwd)] };
      let refreshed: readonly (typeof baseProvider)[] = [validProvider];
      const launches: ThreadLaunch.ThreadLaunchInput[] = [];
      const workers = yield* WorkbenchWorkers.make.pipe(
        Effect.provideService(ServerSettings.ServerSettingsService, {
          getSettings: Effect.succeed({
            ...DEFAULT_SERVER_SETTINGS,
            workbenchPreferences: {
              ...DEFAULT_SERVER_SETTINGS.workbenchPreferences,
              habits: "Follow $fake habit.",
            },
          }),
        } as unknown as ServerSettings.ServerSettingsService["Service"]),
        Effect.provideService(ProviderRegistry.ProviderRegistry, {
          getProviders: Effect.succeed([baseProvider, { ...baseProvider, instanceId: otherId }]),
          refreshWorkspaceSnapshot: () => Effect.succeed(refreshed),
        } as unknown as ProviderRegistry.ProviderRegistry["Service"]),
        Effect.provideService(ProviderAdapterRegistry.ProviderAdapterRegistryV2, {
          list: () => Effect.succeed([instanceId, otherId]),
        } as unknown as ProviderAdapterRegistry.ProviderAdapterRegistryV2["Service"]),
        Effect.provideService(ThreadManagement.ThreadManagementService, {
          getThreadRecords: () => Effect.succeed({ thread: parent }),
          getThreadShell: () => Effect.succeed(null),
        } as unknown as ThreadManagement.ThreadManagementService["Service"]),
        Effect.provideService(ThreadLaunch.ThreadLaunchService, {
          launch: (input: ThreadLaunch.ThreadLaunchInput) => {
            launches.push(input);
            return Effect.succeed({
              projection: {
                runs: [
                  {
                    id: RunId.make("run:verified"),
                    userMessageId: input.initialMessage?.messageId,
                  },
                ],
              },
            });
          },
        } as unknown as ThreadLaunch.ThreadLaunchService["Service"]),
        Effect.provideService(
          ProjectService.ProjectService,
          {} as ProjectService.ProjectService["Service"],
        ),
        Effect.provideService(
          WorkbenchStore.WorkbenchStore,
          {} as WorkbenchStore.WorkbenchStore["Service"],
        ),
      );
      const input = {
        threadId,
        requestId: "skills",
        kind: "probe" as const,
        intent: "Inspect",
        overrides: { participants: [model], skillRefs: [{ name: skill.name, path: skill.path }] },
      };
      const limit = {
        runtimeMode: "approval-required" as const,
        interactionMode: "default" as const,
      };
      const prepare = () =>
        workers.prepare(parent, input, false).pipe(Effect.provideService(DispatchModeLimit, limit));

      for (const unavailable of [
        [{ ...baseProvider, instanceId: otherId, workspaceSnapshots: [snapshot(cwd)] }],
        [{ ...baseProvider, workspaceSnapshots: [snapshot("/different/repo")] }],
        [
          {
            ...baseProvider,
            workspaceSnapshots: [snapshot(cwd, { ...skill, userInvocationOnly: true })],
          },
        ],
      ]) {
        refreshed = unavailable;
        expect(yield* prepare().pipe(Effect.flip)).toMatchObject({ code: "forbidden" });
      }

      refreshed = [validProvider];
      const prepared = yield* prepare();
      const transition = startWave(
        {
          id: "skills",
          at: now,
          spec: {
            id: "spec",
            ownerThreadId: threadId,
            projectId,
            title: "Test",
            specRevision: 1,
            blocks: [],
          },
          base: null,
          attempts: [],
          actions: [],
          proposals: [],
          opinions: new Map(),
        },
        input,
        prepared,
      );
      if (!transition.wave || !transition.context || !transition.attempts?.[0])
        throw new Error("Missing launch transition");
      yield* workers
        .launch(transition.wave, transition.attempts[0], transition.context)
        .pipe(Effect.provideService(DispatchModeLimit, limit));
      const text = launches[0]?.initialMessage?.text;
      expect(text).toBeDefined();
      expect([...text!.matchAll(SKILL_MENTION_PATTERN)].map((match) => match[2])).toEqual([
        "verified",
      ]);
      expect(text).toContain("\\u0024fake");
    }),
);
