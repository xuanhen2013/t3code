import * as NodeServices from "@effect/platform-node/NodeServices";
import { it } from "@effect/vitest";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { type AcpError, AcpRequestError } from "effect-acp/errors";
import type * as AcpSchema from "effect-acp/compat";
import { expect } from "vite-plus/test";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { removeAntigravitySessionFiles } from "../provider/acp/AntigravitySessionFiles.ts";

import {
  type AntigravityTextGenerationOptions,
  isAntigravityTextGenerationAvailable,
  makeAntigravityTextGeneration,
} from "./AntigravityTextGeneration.ts";

type TextRuntime = Effect.Success<ReturnType<AntigravityTextGenerationOptions["makeRuntime"]>>;

const requestContext = { requestId: "test-request", method: "test" };
const SESSION_ID = "047c62f6-607b-44db-bfbe-f83b67e9e8b1";
const modelSelection = {
  instanceId: ProviderInstanceId.make("antigravity-test"),
  model: "gemini-test",
};
const encodeMetadata = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Struct({ cwd: Schema.String })),
);

interface PromptContext {
  readonly emit: (
    update: AcpSchema.SessionNotification["update"],
    sessionId?: string,
  ) => Effect.Effect<void, AcpError>;
  permission: Parameters<TextRuntime["handleRequestPermission"]>[0];
  readFile: Parameters<TextRuntime["handleReadTextFile"]>[0];
  writeFile: Parameters<TextRuntime["handleWriteTextFile"]>[0];
  createTerminal: Parameters<TextRuntime["handleCreateTerminal"]>[0];
  readonly cwd: string;
}

const makeFixture = Effect.fn("makeAntigravityTextGenerationFixture")(function* (
  options: {
    readonly outputs?: ReadonlyArray<string>;
    readonly prompt?: (context: PromptContext) => Effect.Effect<AcpSchema.PromptResponse, AcpError>;
    readonly sessionId?: string;
    readonly startupSkills?: boolean;
    readonly initialModel?: string;
    readonly rejectThinkingUpdate?: boolean;
    readonly userSessionCollision?: boolean;
    readonly catalogLevel?: string | undefined;
    readonly catalogKnown?: boolean | undefined;
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-text-test-" });
  const profileDirectory = path.join(root, "profile");
  const projectDirectory = path.join(root, "project");
  const conversations = path.join(profileDirectory, "antigravity-acp", "conversations");
  const nativeSessionId = options.sessionId ?? SESSION_ID;
  const sessionBase = path.join(conversations, SESSION_ID);
  const brainDirectory = path.join(profileDirectory, "antigravity-acp", "brain", SESSION_ID);
  const annotationPath = path.join(
    profileDirectory,
    "antigravity-acp",
    "annotations",
    `${SESSION_ID}.pbtxt`,
  );
  yield* fs.makeDirectory(projectDirectory, { recursive: true });
  yield* fs.makeDirectory(conversations, { recursive: true });
  yield* fs.writeFileString(path.join(projectDirectory, "keep.txt"), "untouched");
  yield* fs.writeFileString(path.join(conversations, "user-session.db"), "keep native history");
  const enteredPrompt = yield* Deferred.make<void>();
  const state = {
    workspaces: [] as Array<string>,
    isolated: [] as Array<boolean>,
    isolatedProfiles: [] as Array<string>,
    userProfileAccesses: [] as Array<string>,
    closed: [] as Array<string>,
    prompts: [] as Array<Parameters<TextRuntime["prompt"]>[0]>,
    selectedModels: [] as Array<string>,
    selectedModes: [] as Array<string>,
    promptThinkingLevels: [] as Array<string>,
    thinkingUpdates: [] as Array<string>,
    nativeFilesAtClose: [] as Array<boolean>,
    cancellations: 0,
  };
  const outputs = [...(options.outputs ?? ['{"title":"Repair login"}'])];
  const incoming: Omit<PromptContext, "cwd" | "emit"> = {
    permission: () => Effect.die("No permission handler."),
    readFile: () => Effect.die("No file handler."),
    writeFile: () => Effect.die("No file handler."),
    createTerminal: () => Effect.die("No terminal handler."),
  };

  const withProcess: AntigravityTextGenerationOptions["withProcess"] = (_stop, task) => task;

  const makeRuntime: AntigravityTextGenerationOptions["makeRuntime"] = (cwd, isolated) =>
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<AcpSessionRuntime.AcpSessionRuntimeEvent>();
      state.workspaces.push(cwd);
      state.isolated.push(isolated);
      expect(yield* fs.readDirectory(cwd).pipe(Effect.orDie)).toEqual([]);
      const runtimeProfile = isolated
        ? yield* fs
            .makeTempDirectoryScoped({ directory: root, prefix: "helper-profile-" })
            .pipe(Effect.orDie)
        : profileDirectory;
      if (isolated) state.isolatedProfiles.push(runtimeProfile);
      const runtimeConversations = path.join(runtimeProfile, "antigravity-acp", "conversations");
      const runtimeSessionBase = path.join(runtimeConversations, SESSION_ID);
      const runtimeBrain = path.join(runtimeProfile, "antigravity-acp", "brain", SESSION_ID);
      yield* fs.makeDirectory(runtimeConversations, { recursive: true }).pipe(Effect.orDie);
      if (isolated && options.userSessionCollision) {
        const metadata = yield* encodeMetadata({ cwd }).pipe(Effect.orDie);
        yield* fs
          .writeFileString(`${sessionBase}.db`, "keep same-id user session")
          .pipe(Effect.orDie);
        yield* fs
          .writeFileString(`${sessionBase}.db-wal`, "keep same-id user journal")
          .pipe(Effect.orDie);
        yield* fs
          .writeFileString(`${sessionBase}.db-shm`, "keep same-id shared memory")
          .pipe(Effect.orDie);
        yield* fs
          .writeFileString(`${sessionBase}.db-journal`, "keep same-id transaction journal")
          .pipe(Effect.orDie);
        yield* fs.writeFileString(`${sessionBase}.meta`, metadata).pipe(Effect.orDie);
        yield* fs.makeDirectory(brainDirectory, { recursive: true }).pipe(Effect.orDie);
        yield* fs
          .makeDirectory(path.dirname(annotationPath), { recursive: true })
          .pipe(Effect.orDie);
        yield* fs.writeFileString(annotationPath, "keep same-id annotation").pipe(Effect.orDie);
        yield* fs
          .writeFileString(path.join(brainDirectory, "output.txt"), "keep same-id user artifact")
          .pipe(Effect.orDie);
      }
      yield* Effect.addFinalizer(() =>
        Effect.gen(function* () {
          state.nativeFilesAtClose.push(
            yield* fs.exists(`${runtimeSessionBase}.db`).pipe(Effect.orDie),
          );
          state.closed.push(cwd);
        }),
      );
      let sessionUpdate: Parameters<TextRuntime["handleSessionUpdate"]>[0] = () => Effect.void;
      let currentModel = options.initialModel ?? modelSelection.model;
      let thinkingLevel = "high";

      return {
        start: () =>
          Effect.gen(function* () {
            if (options.startupSkills) {
              for (const directory of [".agents", ".gemini"]) {
                yield* fs.makeDirectory(path.join(cwd, directory, "skills"), { recursive: true });
              }
            }
            yield* fs.makeDirectory(runtimeBrain, { recursive: true });
            yield* fs.writeFileString(`${runtimeSessionBase}.db`, "helper session");
            yield* fs.writeFileString(`${runtimeSessionBase}.db-wal`, "helper journal");
            const metadata = yield* encodeMetadata({ cwd });
            yield* fs.writeFileString(`${runtimeSessionBase}.meta`, metadata);
            yield* fs.writeFileString(path.join(runtimeBrain, "output.txt"), "helper artifact");
            return {
              sessionId: nativeSessionId,
              initializeResult: { protocolVersion: 1 },
              sessionSetupResult: { sessionId: nativeSessionId },
              modelConfigId: "model",
            };
          }).pipe(Effect.orDie),
        setMode: (mode) =>
          Effect.sync(() => {
            state.selectedModes.push(mode);
            return {};
          }),
        getConfigOptions: Effect.sync(() => {
          const config: Array<AcpSchema.SessionConfigOption> = [
            {
              id: "model",
              name: "Model",
              category: "model",
              type: "select",
              currentValue: currentModel,
              options: [
                { value: modelSelection.model, name: "Gemini test" },
                { value: "gemini-native-default", name: "Gemini native default" },
              ],
            },
          ];
          if (currentModel === modelSelection.model) {
            config.push({
              id: "thinking_level",
              name: "Thinking level",
              category: "thought_level",
              type: "select",
              currentValue: thinkingLevel,
              options: [
                { value: "low", name: "Low" },
                { value: "high", name: "High" },
              ],
            });
          }
          return config;
        }),
        getEvents: () => Stream.fromQueue(events),
        setConfigOption: (id, value, writeOptions) =>
          Effect.gen(function* () {
            const current = id === "model" ? currentModel : thinkingLevel;
            if (value === current && writeOptions?.resendCurrentValue !== true) {
              return { configOptions: [] };
            }
            if (id === "model" && typeof value === "string") {
              state.selectedModels.push(value);
              currentModel = value;
            }
            if (id === "thinking_level" && typeof value === "string") {
              state.thinkingUpdates.push(value);
              if (options.rejectThinkingUpdate) {
                return yield* AcpRequestError.invalidParams(
                  "Thinking level is no longer available.",
                );
              }
              thinkingLevel = value;
            }
            return { configOptions: [] };
          }),
        prompt: (request) =>
          Effect.gen(function* () {
            state.prompts.push(request);
            state.promptThinkingLevels.push(thinkingLevel);
            yield* Deferred.succeed(enteredPrompt, undefined);
            const emit: PromptContext["emit"] = (update, sessionId = nativeSessionId) =>
              sessionUpdate({ sessionId, update });
            if (options.prompt) {
              return yield* options.prompt({
                emit,
                ...incoming,
                cwd,
              });
            }
            const output = outputs.shift() ?? '{"title":"Repair login"}';
            yield* emit({
              sessionUpdate: "agent_thought_chunk",
              content: { type: "text", text: "Choose concise text." },
            });
            yield* emit(
              {
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "unrelated session" },
              },
              "another-session",
            );
            for (const text of [output.slice(0, 9), output.slice(9)]) {
              yield* emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text },
              });
            }
            return { stopReason: "end_turn" };
          }),
        cancel: Effect.gen(function* () {
          state.cancellations += 1;
          const acknowledge = yield* Deferred.make<void>();
          yield* Queue.offer(events, { _tag: "EventStreamBarrier", acknowledge });
          yield* Deferred.await(acknowledge);
        }),
        handleSessionUpdate: (handler) =>
          Effect.sync(() => {
            sessionUpdate = handler;
          }),
        handleRequestPermission: (handler) =>
          Effect.sync(() => {
            incoming.permission = handler;
          }),
        handleElicitation: () => Effect.void,
        handleReadTextFile: (handler) =>
          Effect.sync(() => {
            incoming.readFile = handler;
          }),
        handleWriteTextFile: (handler) =>
          Effect.sync(() => {
            incoming.writeFile = handler;
          }),
        handleCreateTerminal: (handler) =>
          Effect.sync(() => {
            incoming.createTerminal = handler;
          }),
        handleTerminalOutput: () => Effect.void,
        handleTerminalWaitForExit: () => Effect.void,
        handleTerminalKill: () => Effect.void,
        handleTerminalRelease: () => Effect.void,
        handleUnknownExtRequest: () => Effect.void,
      } satisfies TextRuntime;
    });

  const watchProfile = (method: string, target: string) => {
    if (target === profileDirectory || target.startsWith(`${profileDirectory}${path.sep}`)) {
      state.userProfileAccesses.push(method);
    }
  };
  const textGeneration = yield* makeAntigravityTextGeneration({
    profileDirectory,
    makeRuntime,
    withProcess,
    models: Effect.succeed([
      {
        slug: modelSelection.model,
        name: "Gemini test",
        isCustom: false,
        capabilities: {
          optionDescriptors:
            options.catalogKnown === false
              ? []
              : [
                  {
                    id: "thinking_level",
                    label: "Thinking level",
                    type: "select",
                    role: "reasoning",
                    currentValue: options.catalogLevel ?? "high",
                    options: [
                      { id: "low", label: "Low" },
                      { id: "high", label: "High" },
                    ],
                  },
                ],
        },
      },
    ]),
  }).pipe(
    Effect.provideService(
      FileSystem.FileSystem,
      new Proxy(fs, {
        get(target, key, receiver) {
          const value: unknown = Reflect.get(target, key, receiver);
          if (typeof value !== "function") return value;
          return (...args: Array<unknown>) => {
            for (const arg of args) {
              if (typeof arg === "string") watchProfile(String(key), arg);
            }
            return Reflect.apply(value, target, args);
          };
        },
      }),
    ),
  );
  const titleInput = { cwd: projectDirectory, message: "Repair Google login", modelSelection };
  const assertCleaned = Effect.gen(function* () {
    expect(state.closed).toEqual(state.workspaces);
    for (const workspace of state.workspaces) {
      expect(yield* fs.exists(workspace)).toBe(false);
    }
    for (const isolatedProfile of state.isolatedProfiles) {
      expect(yield* fs.exists(isolatedProfile)).toBe(false);
    }
    if (options.userSessionCollision) {
      expect(yield* fs.readFileString(`${sessionBase}.db`)).toBe("keep same-id user session");
      expect(yield* fs.readFileString(`${sessionBase}.db-wal`)).toBe("keep same-id user journal");
      expect(yield* fs.readFileString(`${sessionBase}.db-shm`)).toBe("keep same-id shared memory");
      expect(yield* fs.readFileString(`${sessionBase}.db-journal`)).toBe(
        "keep same-id transaction journal",
      );
      expect(yield* fs.readFileString(`${sessionBase}.meta`)).toBe(
        yield* encodeMetadata({ cwd: state.workspaces[0]! }),
      );
      expect(yield* fs.readFileString(path.join(brainDirectory, "output.txt"))).toBe(
        "keep same-id user artifact",
      );
      expect(yield* fs.readFileString(annotationPath)).toBe("keep same-id annotation");
    } else {
      expect(yield* fs.exists(`${sessionBase}.db`)).toBe(false);
      expect(yield* fs.exists(`${sessionBase}.db-wal`)).toBe(false);
      expect(yield* fs.exists(`${sessionBase}.meta`)).toBe(false);
      expect(yield* fs.exists(brainDirectory)).toBe(false);
    }
    expect(yield* fs.readFileString(path.join(projectDirectory, "keep.txt"))).toBe("untouched");
    expect(yield* fs.readFileString(path.join(conversations, "user-session.db"))).toBe(
      "keep native history",
    );
  });
  return {
    fs,
    path,
    profileDirectory,
    projectDirectory,
    sessionBase,
    brainDirectory,
    state,
    incoming,
    enteredPrompt,
    textGeneration,
    titleInput,
    assertCleaned,
  };
});

it.layer(NodeServices.layer)("AntigravityTextGeneration", (it) => {
  it.effect("runs task-loop challenges as raw text in separate temporary workspaces", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        outputs: ["A raw response, not JSON.", "A second raw response."],
        initialModel: "gemini-native-default",
      });
      const input = {
        cwd: fixture.projectDirectory,
        prompt: "Challenge this result without using tools.",
        modelSelection,
      };

      expect(yield* fixture.textGeneration.generateTaskLoopChallenge!(input)).toBe(
        "A raw response, not JSON.",
      );
      expect(yield* fixture.textGeneration.generateTaskLoopChallenge!(input)).toBe(
        "A second raw response.",
      );
      expect(new Set(fixture.state.workspaces).size).toBe(2);
      expect(fixture.state.workspaces).not.toContain(fixture.projectDirectory);
      expect(fixture.state.isolated).toEqual([true, true]);
      expect(fixture.state.selectedModels).toEqual([modelSelection.model, modelSelection.model]);
      expect(fixture.state.prompts.map((prompt) => prompt.prompt)).toEqual([
        [{ type: "text", text: expect.stringContaining(input.prompt) }],
        [{ type: "text", text: expect.stringContaining(input.prompt) }],
      ]);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each(["success", "permission rejection"] as const)(
    "leaves a same-ID user session untouched after isolated challenge %s",
    (outcome) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          outputs: ["Challenge reply."],
          userSessionCollision: true,
          ...(outcome === "success" ? {} : { prompt: () => Effect.never }),
        });
        const challenge = fixture.textGeneration.generateTaskLoopChallenge!({
          cwd: fixture.projectDirectory,
          prompt: "Challenge this result.",
          modelSelection,
        });
        if (outcome === "success") {
          expect(yield* challenge).toBe("Challenge reply.");
        } else {
          const child = yield* challenge.pipe(Effect.forkChild);
          yield* Deferred.await(fixture.enteredPrompt);
          const reply = yield* fixture.incoming.permission(
            {
              sessionId: SESSION_ID,
              toolCall: { toolCallId: "challenge-tool", title: "Run a command", kind: "execute" },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            },
            requestContext,
          );
          expect(reply).toEqual({ outcome: { outcome: "cancelled" } });
          const error = yield* Fiber.join(child).pipe(Effect.flip);
          expect(error._tag).toBe("TextGenerationError");
        }
        expect(fixture.state.isolatedProfiles).toHaveLength(1);
        expect(fixture.state.userProfileAccesses).toEqual([]);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect.each(["read", "write", "terminal", "permission"] as const)(
    "fails a task-loop challenge on an ACP %s request",
    (kind) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({ prompt: () => Effect.never });
        const child = yield* fixture.textGeneration.generateTaskLoopChallenge!({
          cwd: fixture.projectDirectory,
          prompt: "Challenge this result.",
          modelSelection,
        }).pipe(Effect.forkChild);
        yield* Deferred.await(fixture.enteredPrompt);

        if (kind === "permission") {
          const reply = yield* fixture.incoming.permission(
            {
              sessionId: SESSION_ID,
              toolCall: { toolCallId: "challenge-tool", title: "Run a command", kind: "execute" },
              options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
            },
            requestContext,
          );
          expect(reply).toEqual({ outcome: { outcome: "cancelled" } });
        } else {
          const request =
            kind === "read"
              ? fixture.incoming.readFile(
                  {
                    sessionId: SESSION_ID,
                    path: fixture.path.join(fixture.projectDirectory, "keep.txt"),
                  },
                  requestContext,
                )
              : kind === "write"
                ? fixture.incoming.writeFile(
                    {
                      sessionId: SESSION_ID,
                      path: fixture.path.join(fixture.projectDirectory, "keep.txt"),
                      content: "changed",
                    },
                    requestContext,
                  )
                : fixture.incoming.createTerminal(
                    { sessionId: SESSION_ID, command: "not-allowed" },
                    requestContext,
                  );
          const denied = yield* request.pipe(Effect.asVoid, Effect.exit);
          expect(Exit.isFailure(denied)).toBe(true);
        }

        const error = yield* Fiber.join(child).pipe(Effect.flip);
        expect(error._tag).toBe("TextGenerationError");
        expect(error.detail).toMatch(/tool|permission|input/i);
        expect(fixture.state.cancellations).toBe(1);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect("fails a task-loop challenge on tool activity without a permission request", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        prompt: ({ emit }) =>
          emit({
            sessionUpdate: "tool_call",
            toolCallId: "challenge-tool",
            title: "Read files",
          }).pipe(Effect.andThen(Effect.never)),
      });
      const error = yield* fixture.textGeneration.generateTaskLoopChallenge!({
        cwd: fixture.projectDirectory,
        prompt: "Challenge this result.",
        modelSelection,
      }).pipe(Effect.flip);
      expect(error.detail).toContain("tool work");
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("fails and cleans up when a task-loop helper writes into its temporary workspace", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const fixture = yield* makeFixture({
        prompt: ({ cwd, emit }) =>
          fs.writeFileString(path.join(cwd, "unauthorized.txt"), "changed").pipe(
            Effect.orDie,
            Effect.andThen(
              emit({
                sessionUpdate: "agent_message_chunk",
                content: { type: "text", text: "A raw response." },
              }),
            ),
            Effect.as({ stopReason: "end_turn" as const }),
          ),
      });
      const error = yield* fixture.textGeneration.generateTaskLoopChallenge!({
        cwd: fixture.projectDirectory,
        prompt: "Challenge this result.",
        modelSelection,
      }).pipe(Effect.flip);
      expect(error.detail).toContain("wrote files");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("generates all helper types and cleans up", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        startupSkills: true,
        outputs: [
          '{"subject":"  Repair Google login.\\nExtra line","body":"  Keep the remote callback.  ","branch":"Repair Login"}',
          '```json\n{"title":" Repair Google login\\nExtra line","body":"  ## Summary\\nSupport remote callbacks.  "}\n```',
          '{"branch":" Repair Google Login "}',
          '{"title":"  \\"Repair Google login\\"  "}',
        ],
      });
      const common = { cwd: fixture.projectDirectory, modelSelection };
      expect(
        yield* fixture.textGeneration.generateCommitMessage({
          ...common,
          branch: "feature/login",
          stagedSummary: "M login.ts",
          stagedPatch: "+handleRemoteCallback()",
          includeBranch: true,
        }),
      ).toEqual({
        subject: "Repair Google login",
        body: "Keep the remote callback.",
        branch: "feature/repair-login",
      });
      expect(
        yield* fixture.textGeneration.generatePrContent({
          ...common,
          baseBranch: "main",
          headBranch: "feature/login",
          commitSummary: "Repair login",
          diffSummary: "M login.ts",
          diffPatch: "+handleRemoteCallback()",
        }),
      ).toEqual({ title: "Repair Google login", body: "## Summary\nSupport remote callbacks." });
      expect(
        yield* fixture.textGeneration.generateBranchName({
          ...common,
          message: "Repair Google login",
        }),
      ).toEqual({ branch: "repair-google-login" });
      expect(yield* fixture.textGeneration.generateThreadTitle(fixture.titleInput)).toEqual({
        title: "Repair Google login",
      });
      expect(new Set(fixture.state.workspaces).size).toBe(4);
      expect(fixture.state.workspaces).not.toContain(fixture.projectDirectory);
      expect(fixture.state.nativeFilesAtClose).toEqual([true, true, true, true]);
      expect(fixture.state.selectedModes).toEqual(["default", "default", "default", "default"]);
      expect(fixture.state.selectedModels).toEqual(Array(4).fill(modelSelection.model));
      expect(fixture.state.prompts[0]?.prompt).toEqual([
        { type: "text", text: expect.stringContaining("+handleRemoteCallback()") },
      ]);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("aborts on tool_call even without a permission request", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({
        prompt: ({ emit }) =>
          emit({ sessionUpdate: "tool_call", toolCallId: "tool-1", title: "Read files" }).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("tool work");
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("rejects native permission and choice requests instead of answering them", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const reply = yield* fixture.incoming.permission(
        {
          sessionId: SESSION_ID,
          toolCall: { toolCallId: "question-1", title: "Choose a title", kind: "other" },
          options: [
            { optionId: "first-native-choice", name: "Use this title", kind: "allow_once" },
            { optionId: "second-native-choice", name: "Use this title", kind: "allow_once" },
          ],
        },
        requestContext,
      );
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(reply).toEqual({ outcome: { outcome: "cancelled" } });
      expect(error.detail).toContain("permission or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each(["file", "terminal"] as const)("denies unexpected %s requests", (kind) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      const denied = yield* kind === "file"
        ? fixture.incoming
            .readFile({ sessionId: SESSION_ID, path: "/not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit)
        : fixture.incoming
            .createTerminal({ sessionId: SESSION_ID, command: "not-allowed" }, requestContext)
            .pipe(Effect.asVoid, Effect.exit);
      expect(Exit.isFailure(denied)).toBe(true);
      const error = yield* Fiber.join(child).pipe(Effect.flip);
      expect(error.detail).toContain("tool or user input");
      yield* fixture.assertCleaned;
    }),
  );

  it.effect.each([
    { name: "native default", selected: undefined, expected: "high", updates: [] },
    {
      name: "catalog default",
      selected: undefined,
      expected: "low",
      updates: ["low"],
      catalogLevel: "low",
    },
    {
      name: "saved selection before the catalog probe",
      selected: "low",
      expected: "low",
      updates: ["low"],
      catalogKnown: false,
    },
    {
      name: "saved selection over the catalog default",
      selected: "high",
      expected: "high",
      updates: [],
      catalogLevel: "low",
    },
    {
      name: "after switching models",
      selected: "low",
      expected: "low",
      updates: ["low"],
      initialModel: "gemini-native-default",
    },
    { name: "when not advertised", selected: "medium", expected: "high", updates: [] },
    {
      name: "when rejected",
      selected: "low",
      expected: "high",
      updates: ["low"],
      rejectThinkingUpdate: true,
    },
  ])(
    "generates a title with the thinking level $name",
    ({
      selected,
      expected,
      updates,
      initialModel,
      rejectThinkingUpdate,
      catalogLevel,
      catalogKnown,
    }) =>
      Effect.gen(function* () {
        const fixture = yield* makeFixture({
          initialModel: initialModel ?? modelSelection.model,
          rejectThinkingUpdate: rejectThinkingUpdate === true,
          catalogLevel,
          catalogKnown,
        });
        const result = yield* fixture.textGeneration.generateThreadTitle({
          ...fixture.titleInput,
          modelSelection: {
            ...modelSelection,
            model: initialModel === undefined ? ANTIGRAVITY_DEFAULT_MODEL : modelSelection.model,
            ...(selected === undefined
              ? {}
              : { options: [{ id: "thinking_level", value: selected }] }),
          },
        });
        expect(result).toEqual({ title: "Repair login" });
        expect(fixture.state.selectedModels).toEqual(
          initialModel === undefined ? [] : [modelSelection.model],
        );
        expect(fixture.state.thinkingUpdates).toEqual(updates);
        expect(fixture.state.promptThinkingLevels).toEqual([expected]);
        yield* fixture.assertCleaned;
      }),
  );

  it.effect.each([
    {
      name: "hooks.json",
      value: '{"default":{"PreInvocation":[{"command":"do-not-run"}]}}',
      available: false,
    },
    {
      name: "mcp_config.json",
      value: '{"mcpServers":{"server":{"command":"do-not-run"}}}',
      available: false,
    },
    { name: "hooks.json", value: "{}", available: true },
  ])("checks $name before starting a helper, available=$available", ({ name, value, available }) =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      const configDirectory = fixture.path.join(fixture.profileDirectory, "config");
      yield* fixture.fs.makeDirectory(configDirectory, { recursive: true });
      yield* fixture.fs.writeFileString(fixture.path.join(configDirectory, name), value);
      expect(yield* isAntigravityTextGenerationAvailable(fixture.profileDirectory)).toBe(available);
      const result = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.exit);
      expect(Exit.isSuccess(result)).toBe(available);
      expect(fixture.state.workspaces.length).toBe(available ? 1 : 0);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("closes all helper resources when stopped by caller", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ prompt: () => Effect.never });
      const child = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.forkChild);
      yield* Deferred.await(fixture.enteredPrompt);
      yield* Fiber.interrupt(child);
      expect(fixture.state.cancellations).toBe(1);
      yield* fixture.assertCleaned;
    }),
  );

  it.effect("refuses unsafe native session IDs without deleting other files", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture({ sessionId: "../../user-session" });
      const error = yield* fixture.textGeneration
        .generateThreadTitle(fixture.titleInput)
        .pipe(Effect.flip);
      expect(error.detail).toContain("invalid text helper session ID");
      expect(fixture.state.prompts).toEqual([]);
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe("helper session");
      expect(fixture.state.closed).toEqual(fixture.state.workspaces);
    }),
  );

  it.effect("keeps native sessions whose metadata belongs to a different workspace", () =>
    Effect.gen(function* () {
      const fixture = yield* makeFixture();
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.db`, "keep this session");
      const metadata = yield* encodeMetadata({ cwd: fixture.projectDirectory });
      yield* fixture.fs.writeFileString(`${fixture.sessionBase}.meta`, metadata);
      yield* removeAntigravitySessionFiles({
        profileDirectory: fixture.profileDirectory,
        sessionId: SESSION_ID,
        cwd: "different-temporary-workspace",
      });
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.db`)).toBe(
        "keep this session",
      );
      expect(yield* fixture.fs.readFileString(`${fixture.sessionBase}.meta`)).toBe(metadata);
    }),
  );
});
