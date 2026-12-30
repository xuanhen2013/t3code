import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeUtil from "node:util";
import { it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Path from "effect/Path";
import * as References from "effect/References";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import { createModelSelection } from "@t3tools/shared/model";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expect } from "vite-plus/test";

import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { CodexSettings } from "@t3tools/contracts/settings";

import * as ServerConfig from "../config.ts";
import { makeProcessProbe, processProbeSource } from "../testUtils/processProbe.ts";
import type * as TextGeneration from "./TextGeneration.ts";
import { makeCodexTextGeneration } from "./CodexTextGeneration.ts";
import { runCodexTaskLoopChallenge } from "./CodexTaskLoopChallenge.ts";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
const decodeCodexSettings = Schema.decodeSync(CodexSettings);

const DEFAULT_TEST_MODEL_SELECTION = createModelSelection(
  ProviderInstanceId.make("codex"),
  "gpt-5.4-mini",
);

const layerCodexTextGenerationTest = ServerConfig.ServerConfig.layerTest(process.cwd(), {
  prefix: "t3code-codex-text-generation-test-",
}).pipe(Layer.provideMerge(NodeServices.layer));

interface FakeCodexInput {
  output: string;
  lifecyclePort?: number;
  requireArg?: string;
  forbidArg?: string;
  mcpServers?: ReadonlyArray<{ name: string; enabled: boolean }> | number;
  requiredCwd?: string;
  requireInstructions?: string;
  requireCanonicalOutputPath?: boolean;
  requireDaybreakOff?: boolean;
  cliProbeVersion?: string | null | undefined;
  capturePath?: string;
  appServerUserAgent?: string;
  appServerThreadOverride?: Record<string, unknown>;
  appServerTurnScenario?: "request" | "wrong-thread" | "failed-turn";
}

function makeFakeCodexBinary(dir: string, input: FakeCodexInput) {
  const check = JSON.stringify({
    requireArg: input.requireArg ?? null,
    forbidArg: input.forbidArg ?? null,
    mcpServers: input.mcpServers ?? [],
    requiredCwd: input.requiredCwd ?? null,
    requireInstructions: input.requireInstructions ?? null,
    requireCanonicalOutputPath: input.requireCanonicalOutputPath ?? false,
    requireDaybreakOff: input.requireDaybreakOff ?? false,
    cliProbeVersion: input.cliProbeVersion === undefined ? "0.174.0" : input.cliProbeVersion,
    capturePath: input.capturePath ?? null,
    appServerUserAgent:
      input.appServerUserAgent ?? "t3-test/0.179.0 (Mac OS 15.7.9; arm64) unknown (t3-test; 0.0.1)",
    appServerThreadOverride: input.appServerThreadOverride ?? {},
    appServerTurnScenario: input.appServerTurnScenario ?? "normal",
    output: input.output,
  });
  return Effect.gen(function* () {
    const path = yield* Path.Path;
    return writeFakeCli({
      directory: path.join(dir, "bin"),
      name: "codex",
      source: [
        'import * as NodeFS from "node:fs";',
        'import * as NodeReadline from "node:readline";',
        `const check = ${check};`,
        "const args = process.argv.slice(2);",
        'if (args.includes("--version")) {',
        '  console.log(check.cliProbeVersion === null ? "unknown" : `codex-cli ${check.cliProbeVersion}`);',
        "  process.exit(0);",
        "}",
        'if (args.includes("app-server")) {',
        "  const frames = [];",
        "  const env = Object.fromEntries(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'T3CODE_CODEX_LAUNCH_ARGS'].map((key) => [key, process.env[key] ?? null]));",
        "  const capture = () => { if (check.capturePath !== null) NodeFS.writeFileSync(check.capturePath, JSON.stringify({ args, cwd: process.cwd(), env, frames })); };",
        '  const send = (record) => process.stdout.write(JSON.stringify(record) + "\\n");',
        "  capture();",
        "  for await (const line of NodeReadline.createInterface({ input: process.stdin })) {",
        "    const frame = JSON.parse(line);",
        "    frames.push(frame); capture();",
        '    if (frame.method === "initialize") {',
        '      send({ id: frame.id, result: { userAgent: check.appServerUserAgent, codexHome: "/fake-home", platformFamily: "unix", platformOs: "macos" } });',
        '    } else if (frame.method === "thread/start") {',
        '      const thread = { id: "thread-1", sessionId: "thread-1", ephemeral: true, environments: [], cliVersion: "0.179.0", cwd: frame.params.cwd, createdAt: 0, updatedAt: 0, preview: "", modelProvider: "fixture", source: "vscode", status: { type: "idle" }, turns: [], projectId: null, ...check.appServerThreadOverride.thread };',
        '      const result = { isolatedDynamicTools: true, model: frame.params.model, modelProvider: "fixture", cwd: frame.params.cwd, instructionSources: [], approvalPolicy: "never", approvalsReviewer: "user", sandbox: { type: "readOnly", networkAccess: false }, ...check.appServerThreadOverride, thread };',
        "      send({ id: frame.id, result });",
        '    } else if (frame.method === "turn/start") {',
        '      const turn = { id: "turn-1", items: [], status: "inProgress", error: null };',
        "      send({ id: frame.id, result: { turn } });",
        '      if (check.appServerTurnScenario === "request") {',
        '        send({ id: 999, method: "item/tool/requestUserInput", params: { threadId: "thread-1", turnId: "turn-1", itemId: "item-1", questions: [] } });',
        "      } else {",
        '        const threadId = check.appServerTurnScenario === "wrong-thread" ? "other-thread" : "thread-1";',
        '        send({ method: "item/completed", params: { threadId, turnId: "turn-1", completedAtMs: 0, item: { type: "agentMessage", id: "item-1", text: check.output, phase: null } } });',
        '        send({ method: "turn/completed", params: { threadId, turn: { ...turn, status: check.appServerTurnScenario === "failed-turn" ? "failed" : "completed" } } });',
        "      }",
        "    } else if (frame.id !== undefined && frame.method !== undefined) {",
        '      send({ id: frame.id, error: { code: -32601, message: "unsupported fake method" } });',
        "    }",
        "  }",
        "  process.exit(0);",
        "}",
        'const isMcpList = args.includes("mcp") && args.includes("list");',
        ...(input.lifecyclePort === undefined
          ? []
          : [
              "if (!isMcpList) {",
              'process.on("SIGTERM", () => {});',
              processProbeSource(input.lifecyclePort),
              "await new Promise(() => {});",
              "}",
            ]),
        "if (isMcpList) {",
        '  if (typeof check.mcpServers === "number") process.exit(check.mcpServers);',
        "  process.stdout.write(JSON.stringify(check.mcpServers));",
        "  process.exit(0);",
        "}",
        'const originalArgs = ` ${args.join(" ")} `;',
        "let outputPath = null;",
        "let daybreak = true;",
        'let instructions = "";',
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] === "--config") {',
        "    index += 1;",
        '    const value = args[index] ?? "";',
        '    if (value.startsWith("daybreak=")) daybreak = JSON.parse(value.slice("daybreak=".length));',
        '    if (value.startsWith("developer_instructions=")) instructions = JSON.parse(value.slice("developer_instructions=".length));',
        '  } else if (args[index] === "--output-last-message") {',
        "    index += 1;",
        "    outputPath = args[index] ?? null;",
        "  }",
        "}",
        'let stdin = "";',
        "for await (const chunk of process.stdin) stdin += chunk;",
        "function fail(message, code) {",
        '  process.stderr.write(message + "\\n");',
        "  process.exit(code);",
        "}",
        "// Like Codex: a later mcp_servers={...} override replaces servers earlier -c flags defined.",
        "const servers = new Map();",
        "for (let index = 0; index < args.length; index += 1) {",
        '  if (args[index] !== "-c" && args[index] !== "--config") continue;',
        '  const value = args[index + 1] ?? "";',
        '  if (value.startsWith("mcp_servers={")) {',
        '    const named = [...value.matchAll(/"([^"]+)"=\\{enabled=false\\}/g)].map((match) => match[1]);',
        "    for (const name of [...servers.keys()]) {",
        "      if (named.includes(name)) servers.set(name, false);",
        "      else servers.delete(name);",
        "    }",
        '  } else if (value.startsWith("mcp_servers.")) {',
        '    const [name, key] = value.slice("mcp_servers.".length).split(/[.=]/);',
        "    // An enabled flag alone toggles a server another layer (config.toml) defines.",
        '    if (key === "enabled" && !servers.has(name)) continue;',
        '    servers.set(name, servers.get(name) === true || key === "url" || key === "command");',
        "  }",
        "}",
        "for (const [name, hasTransport] of servers) {",
        '  if (!hasTransport) fail("Error loading config.toml: invalid transport in `mcp_servers." + name + "`", 12);',
        "}",
        'if (check.requireDaybreakOff && daybreak) fail("Daybreak is unavailable for this model", 15);',
        'if (check.requiredCwd !== null && process.cwd() !== check.requiredCwd) fail("cannot inspect checkout", 10);',
        "if (check.requireCanonicalOutputPath && outputPath !== null && NodeFS.realpathSync(outputPath) !== outputPath) {",
        '  fail("output path is not canonical: " + outputPath, 16);',
        "}",
        'if (check.requireInstructions !== null && !instructions.includes(check.requireInstructions)) fail("missing writer task", 11);',
        "if (check.requireArg !== null && !originalArgs.includes(` ${check.requireArg} `)) {",
        '  fail("missing arg: " + check.requireArg, 8);',
        "}",
        "if (check.forbidArg !== null && originalArgs.includes(` ${check.forbidArg} `)) {",
        '  fail("forbidden arg: " + check.forbidArg, 9);',
        "}",
        "if (check.capturePath !== null) {",
        '  const schemaIndex = args.indexOf("--output-schema");',
        "  const schema = schemaIndex === -1 ? null : JSON.parse(NodeFS.readFileSync(args[schemaIndex + 1], 'utf8'));",
        "  const env = Object.fromEntries(['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'NODE_OPTIONS', 'T3CODE_CODEX_LAUNCH_ARGS'].map((key) => [key, process.env[key] ?? null]));",
        "  NodeFS.writeFileSync(check.capturePath, JSON.stringify({ args, stdin, cwd: process.cwd(), schema, env }));",
        "}",
        'if (outputPath !== null) NodeFS.writeFileSync(outputPath, check.output + "\\n");',
        "",
      ].join("\n"),
    });
  });
}

function setTempDirectory(directory: string): () => void {
  const previous = process.env.TMPDIR;
  process.env.TMPDIR = directory;
  return () => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
  };
}

function withFakeCodexEnv<A, E, R>(
  input: FakeCodexInput & {
    launchArgs?: string;
    models?: ReadonlyArray<string>;
    defaultModel?: string;
    customModels?: ReadonlyArray<string>;
    managedRuntime?: boolean;
    cliVersion?: string | null;
    environment?: NodeJS.ProcessEnv;
  },
  effectFn: (textGeneration: TextGeneration.TextGeneration["Service"]) => Effect.Effect<A, E, R>,
) {
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-text-" });
    const codexPath = yield* makeFakeCodexBinary(tempDir, input);
    const config = decodeCodexSettings({
      binaryPath: input.managedRuntime ? path.join(tempDir, "unmanaged-codex") : codexPath,
      launchArgs: input.launchArgs,
      customModels: input.customModels,
    });
    const textGeneration = yield* makeCodexTextGeneration(
      config,
      input.environment,
      Effect.succeed({
        version: input.cliVersion ?? null,
        models: (input.models ?? []).map((slug) => ({
          slug,
          name: slug,
          isCustom: false,
          ...(slug === input.defaultModel ? { isDefault: true } : {}),
          capabilities: null,
        })),
      }),
      input.managedRuntime
        ? Effect.succeed({
            config: decodeCodexSettings({ binaryPath: codexPath, launchArgs: input.launchArgs }),
            environment: input.environment ?? process.env,
            revision: "test",
          })
        : undefined,
    );
    return yield* effectFn(textGeneration);
  }).pipe(Effect.scoped);
}

it.layer(layerCodexTextGenerationTest)("CodexTextGeneration", (it) => {
  it.effect("isolates task-loop challenges and preserves the requested Codex model", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const hostEnv = yield* HostProcess.Environment;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-challenge-" });
      const capturePath = path.join(root, "app-server.json");
      const response = "Challenge output is returned without parsing it here.";
      const prompt = "Check the proposed solution without using tools.";
      const requestedModel = "gpt-6-luna";
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ json: response }),
          capturePath,
          models: ["gpt-5.6-luna", "gpt-6-astra", requestedModel],
          defaultModel: "gpt-6-astra",
          mcpServers: [{ name: "risky", enabled: true }],
          environment: {
            PATH: hostEnv.PATH,
            HOME: root,
            USERPROFILE: root,
            SYSTEMROOT: hostEnv.SYSTEMROOT,
            OPENAI_API_KEY: "synthetic-codex-key",
            ANTHROPIC_API_KEY: "synthetic-claude-key",
            NODE_OPTIONS: "--no-warnings",
            T3CODE_CODEX_LAUNCH_ARGS: "--enable shell_tool",
          },
          launchArgs: [
            "--config features.shell_tool=true",
            "--config features.unified_exec=true",
            "--enable shell_tool",
            "--enable unified_exec",
            "--enable hooks",
            "--enable plugins",
            "--enable apps",
            "--enable connectors",
            "--config mcp_servers.risky.command=unsafe-command",
          ].join(" "),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateTaskLoopChallenge!({
              cwd: process.cwd(),
              prompt,
              modelSelection: createModelSelection(
                ProviderInstanceId.make("codex"),
                requestedModel,
              ),
            });
            expect(result).toBe(response);
          }),
      );

      const captured = JSON.parse(yield* fs.readFileString(capturePath)) as {
        args: Array<string>;
        env: Record<string, string | null>;
        frames: Array<{ method?: string; params?: Record<string, unknown> }>;
      };
      const { args } = captured;
      expect(args).toContain("app-server");
      expect(args.join(" ")).not.toContain("unsafe-command");
      expect(args.join(" ")).not.toContain("features.shell_tool=true");
      expect(args).not.toContain("--enable");
      expect(captured.env).toEqual({
        OPENAI_API_KEY: "synthetic-codex-key",
        ANTHROPIC_API_KEY: null,
        NODE_OPTIONS: null,
        T3CODE_CODEX_LAUNCH_ARGS: null,
      });
      const initialize = captured.frames.find((frame) => frame.method === "initialize");
      expect(initialize?.params).toMatchObject({ capabilities: { experimentalApi: true } });
      const thread = captured.frames.find((frame) => frame.method === "thread/start");
      expect(thread?.params).toMatchObject({
        isolatedDynamicTools: true,
        dynamicTools: [],
        environments: [],
        ephemeral: true,
        baseInstructions: "",
        developerInstructions: "",
        approvalPolicy: "never",
        sandbox: "read-only",
        allowProviderModelFallback: false,
        model: requestedModel,
        cwd: process.cwd(),
      });
      const turn = captured.frames.find((frame) => frame.method === "turn/start");
      expect(turn?.params).toMatchObject({
        threadId: "thread-1",
        input: [expect.objectContaining({ type: "text", text: expect.stringContaining(prompt) })],
        outputSchema: { properties: { json: { type: "string" } }, required: ["json"] },
      });
    }),
  );

  it.effect("does not substitute a different Codex model for a challenge", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ json: "unexpected fallback" }),
        models: ["gpt-6-astra"],
        defaultModel: "gpt-6-astra",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration.generateTaskLoopChallenge!({
            cwd: process.cwd(),
            prompt: "Challenge this result.",
            modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna"),
          }).pipe(Effect.flip);
          expect(error._tag).toBe("TextGenerationError");
        }),
    ),
  );

  it.effect.each([
    { name: "old version", userAgent: "t3-test/0.178.0 (test)" },
    { name: "unrecognizable version", userAgent: "unknown app server" },
  ])(
    "rejects a challenge on a Codex app-server with $name before starting a turn",
    ({ userAgent }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-challenge-" });
        const capturePath = path.join(root, "app-server.json");
        yield* withFakeCodexEnv(
          {
            output: JSON.stringify({ json: "unexpected" }),
            capturePath,
            appServerUserAgent: userAgent,
          },
          (textGeneration) =>
            Effect.gen(function* () {
              const error = yield* textGeneration.generateTaskLoopChallenge!({
                cwd: process.cwd(),
                prompt: "Challenge this result.",
                modelSelection: DEFAULT_TEST_MODEL_SELECTION,
              }).pipe(Effect.flip);
              expect(error._tag).toBe("TextGenerationError");
            }),
        );
        const captured = JSON.parse(yield* fs.readFileString(capturePath)) as {
          frames: Array<{ method?: string }>;
        };
        expect(captured.frames.map((frame) => frame.method)).toContain("initialize");
        expect(captured.frames.map((frame) => frame.method)).not.toContain("turn/start");
      }),
  );

  it.effect.each([
    { name: "missing tool isolation", override: { isolatedDynamicTools: false } },
    { name: "inherited instructions", override: { instructionSources: ["/unsafe/AGENTS.md"] } },
    {
      name: "an inherited environment",
      override: { thread: { environments: [{ id: "unsafe" }] } },
    },
    { name: "a persistent thread", override: { thread: { ephemeral: false } } },
    { name: "a different model", override: { model: "different-model" } },
    { name: "permission prompts", override: { approvalPolicy: "on-request" } },
    { name: "a writable sandbox", override: { sandbox: { type: "dangerFullAccess" } } },
    { name: "network access", override: { sandbox: { type: "readOnly", networkAccess: true } } },
  ])("rejects a Codex challenge with $name before starting a turn", ({ override }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-challenge-" });
      const capturePath = path.join(root, "app-server.json");
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ json: "unexpected" }),
          capturePath,
          appServerThreadOverride: override,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const error = yield* textGeneration.generateTaskLoopChallenge!({
              cwd: process.cwd(),
              prompt: "Challenge this result.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            }).pipe(Effect.flip);
            expect(error._tag).toBe("TextGenerationError");
          }),
      );
      const captured = JSON.parse(yield* fs.readFileString(capturePath)) as {
        frames: Array<{ method?: string }>;
      };
      expect(captured.frames.map((frame) => frame.method)).toContain("thread/start");
      expect(captured.frames.map((frame) => frame.method)).not.toContain("turn/start");
    }),
  );

  it.effect("rejects a task-loop response missing the Codex JSON wrapper", () =>
    withFakeCodexEnv(
      { output: JSON.stringify({ unrelated: "not the wrapper" }) },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration.generateTaskLoopChallenge!({
            cwd: process.cwd(),
            prompt: "Challenge this result.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("TextGenerationError");
        }),
    ),
  );

  it.effect.each([
    { name: "a tool or input request", scenario: "request" },
    { name: "a different thread's output", scenario: "wrong-thread" },
    { name: "a failed turn", scenario: "failed-turn" },
  ] as const)("fails a Codex challenge on $name", ({ scenario }) =>
    withFakeCodexEnv(
      { output: JSON.stringify({ json: "must not be accepted" }), appServerTurnScenario: scenario },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration.generateTaskLoopChallenge!({
            cwd: process.cwd(),
            prompt: "Challenge this result.",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          }).pipe(Effect.flip);
          expect(error._tag).toBe("TextGenerationError");
        }),
    ),
  );

  it.effect("kills a stalled exec CLI when its request is interrupted", () =>
    Effect.gen(function* () {
      const probe = yield* makeProcessProbe;
      yield* withFakeCodexEnv({ output: "", lifecyclePort: probe.port }, (textGeneration) =>
        Effect.gen(function* () {
          const fiber = yield* textGeneration
            .generateThreadTitle({
              cwd: process.cwd(),
              message: "Name this thread",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.forkScoped);
          yield* probe.started;

          const interrupted = yield* Fiber.interrupt(fiber).pipe(Effect.forkScoped);
          yield* probe.exited;
          yield* Fiber.join(interrupted);
          const exit = yield* Fiber.await(fiber);
          expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
        }),
      );
    }),
  );

  it.effect.each([
    {
      selectedModel: "gpt-6-luna",
      models: ["gpt-5.6-luna", "gpt-6-astra"],
      defaultModel: "gpt-6-astra",
      expected: "gpt-6-astra",
    },
    { selectedModel: "gpt-6-luna", models: [], expected: "gpt-6-luna" },
  ])(
    "dispatches $expected for $selectedModel from $models",
    ({ selectedModel, models, defaultModel, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Live title" }),
          models,
          ...(defaultModel ? { defaultModel } : {}),
          requireArg: `--model ${expected}`,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: createModelSelection(ProviderInstanceId.make("codex"), selectedModel),
            });
            expect(result.title).toBe("Live title");
          }),
      ),
  );

  it.effect("drops the requested model's options when falling back to another model", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        models: ["gpt-6-astra"],
        requireArg: '--model gpt-6-astra --config model_reasoning_effort="low"',
        forbidArg: 'service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Describe this change",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-6-luna", [
            { id: "reasoningEffort", value: "none" },
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("sends a configured custom model the managed snapshot leaves out", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Live title" }),
        models: ["gpt-6-astra", "gpt-5.6-luna"],
        defaultModel: "gpt-6-astra",
        customModels: ["gpt-5.6-luna-preview"],
        managedRuntime: true,
        requireArg: '--model gpt-5.6-luna-preview --config model_reasoning_effort="high"',
      },
      (textGeneration) =>
        textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Describe this change",
          modelSelection: createModelSelection(
            ProviderInstanceId.make("codex"),
            "gpt-5.6-luna-preview",
            [{ id: "reasoningEffort", value: "high" }],
          ),
        }),
    ),
  );

  it.effect("sends the selected service tier for managed ChatGPT text generation", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ subject: "Update project", body: "" }),
        managedRuntime: true,
        requireArg: '--config service_tier="priority"',
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/chatgpt",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: createModelSelection(ProviderInstanceId.make("codex"), "gpt-5.4", [
            { id: "serviceTier", value: "priority" },
          ]),
        }),
    ),
  );

  it.effect("preserves custom PR instructions while allowing checkout inspection", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Remove default shapes", body: "Removes default shapes." }),
        launchArgs: "--config 'developer_instructions=\"Use TEAM: as the PR title prefix\"'",
        requiredCwd: process.cwd(),
        requireInstructions: "Use TEAM: as the PR title prefix",
        forbidArg: "--config features.shell_tool=false",
        mcpServers: [
          { name: "augmenter", enabled: true },
          { name: "my.server", enabled: true },
          { name: "already-off", enabled: false },
        ],
        requireArg:
          'exec --config mcp_servers={"augmenter"={enabled=false},"my.server"={enabled=false}} --config developer_instructions="Use',
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generatePrContent({
            cwd: process.cwd(),
            baseBranch: "main",
            headBranch: "remove-default-shapes",
            commitSummary: "Remove default shapes",
            diffSummary: "shapes.ts | 2 --",
            diffPatch: "-addDefaultShapes();",
            threadContext: "user: in a few minutes PR will be up then $babysit-pr",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Remove default shapes");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: "0.166.0", expected: true },
    { cliVersion: "0.149.0", expected: false },
  ])(
    "marks text generation threads as not user threads ($cliVersion)",
    ({ cliVersion, expected }) =>
      withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Remove default shapes" }),
          cliVersion,
          ...(expected
            ? { requireArg: "--thread-source thread_title" }
            : { forbidArg: "--thread-source" }),
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Remove default shapes");
          }),
      ),
  );

  it.effect("does not generate when Codex cannot list its MCP servers", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ branch: "remove-default-shapes" }),
        mcpServers: 2,
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const error = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Remove default shapes from characters",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.flip);
          expect(error.detail).toContain("could not list its MCP servers");
        }),
    ),
  );

  it.effect("keeps user hooks off over launch args that turn them on", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Hookless title" }),
        launchArgs: "--config features.hooks=true --enable hooks",
        requireArg: "--config features.codex_hooks=false --config features.hooks=false",
        forbidArg: "--enable",
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Hookless title");
        }),
    ),
  );

  it.effect.each([
    { cliVersion: null, strict: false, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: "0.160.0", strict: true, expected: false },
    { cliVersion: "0.161.0", cliProbeVersion: "0.161.0", strict: true, expected: true },
    { cliVersion: "0.174.0", cliProbeVersion: null, strict: true, expected: false },
  ])("turns off inherited Daybreak when the CLI accepts it ($cliVersion, strict=$strict)", (row) =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({ title: "Background title" }),
        cliVersion: row.cliVersion,
        cliProbeVersion: row.cliProbeVersion,
        launchArgs: `${row.strict ? "--strict-config " : ""}${row.expected ? "--config daybreak=true" : ""}`,
        requireDaybreakOff: row.expected,
        ...(row.expected ? {} : { forbidArg: "--config daybreak=false" }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          const result = yield* textGeneration.generateThreadTitle({
            cwd: process.cwd(),
            message: "Describe this change",
            modelSelection: DEFAULT_TEST_MODEL_SELECTION,
          });
          expect(result.title).toBe("Background title");
        }),
    ),
  );

  it.effect("passes exec-safe launch args into codex exec", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          subject: "Add important change",
          body: "",
        }),
        launchArgs: "--strict-config --oss --local-provider ollama --listen off",
        requireArg: "--strict-config --oss --local-provider ollama",
        forbidArg: "--listen",
      },
      (textGeneration) =>
        textGeneration.generateCommitMessage({
          cwd: process.cwd(),
          branch: "feature/codex-effect",
          stagedSummary: "M README.md",
          stagedPatch: "diff --git a/README.md b/README.md",
          modelSelection: DEFAULT_TEST_MODEL_SELECTION,
        }),
    ),
  );

  it.effect("generates branch names even when the ambient scope is already closed", () =>
    withFakeCodexEnv(
      {
        output: JSON.stringify({
          branch: "feat/background-generation",
        }),
      },
      (textGeneration) =>
        Effect.gen(function* () {
          // Background fibers can outlive request scopes; temp files scoped there would be reaped on creation.
          const closedScope = yield* Scope.make();
          yield* Scope.close(closedScope, Exit.void);

          const generated = yield* textGeneration
            .generateBranchName({
              cwd: process.cwd(),
              message: "Please update session handling.",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            })
            .pipe(Effect.provideService(Scope.Scope, closedScope));

          expect(generated.branch).toBe("feat/background-generation");
        }),
    ),
  );

  it.effect("passes Codex a canonical output path when the temp directory is a symlink", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const realTemp = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-real-" });
      const linkParent = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-codex-link-" });
      const linkedTemp = path.join(linkParent, "tmp");
      yield* fs.symlink(realTemp, linkedTemp);
      const restoreTempDirectory = setTempDirectory(linkedTemp);
      yield* Effect.addFinalizer(() => Effect.sync(restoreTempDirectory));
      yield* withFakeCodexEnv(
        {
          output: JSON.stringify({ title: "Canonical title" }),
          requireCanonicalOutputPath: true,
        },
        (textGeneration) =>
          Effect.gen(function* () {
            const result = yield* textGeneration.generateThreadTitle({
              cwd: process.cwd(),
              message: "Describe this change",
              modelSelection: DEFAULT_TEST_MODEL_SELECTION,
            });
            expect(result.title).toBe("Canonical title");
          }),
      );
    }),
  );
});

it.live("does not log the Codex challenge request even at debug level", () => {
  const logs: string[] = [];
  const logger = Logger.make((entry) => {
    logs.push(
      NodeUtil.inspect(Logger.formatStructured.log(entry), {
        depth: null,
        maxStringLength: null,
        maxArrayLength: null,
      }),
    );
  });
  const marker = "LOCAL-TASK-LOOP-PRIVATE-PROMPT";
  return Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const env = yield* HostProcess.Environment;
    const root = yield* fs.realPath(
      yield* fs.makeTempDirectoryScoped({ prefix: "task-loop-log-codex-" }),
    );
    const binaryPath = yield* Effect.sync(() =>
      writeFakeCli({
        directory: path.join(root, "bin"),
        name: "codex",
        source: [
          'import * as Readline from "node:readline";',
          'const send = (value) => process.stdout.write(JSON.stringify(value) + "\\n");',
          "for await (const line of Readline.createInterface({ input: process.stdin })) {",
          "  const frame = JSON.parse(line);",
          '  if (frame.method === "initialize") send({ id: frame.id, result: { userAgent: "test/0.179.0", codexHome: "/tmp/fake", platformFamily: "unix", platformOs: "macos" } });',
          '  else if (frame.method === "thread/start") send({ id: frame.id, result: { isolatedDynamicTools: true, thread: { id: "thread-1", ephemeral: true, environments: [] }, instructionSources: [], model: frame.params.model, approvalPolicy: "never", sandbox: { type: "readOnly", networkAccess: false } } });',
          '  else if (frame.method === "turn/start") {',
          '    send({ id: frame.id, result: { turn: { id: "turn-1" } } });',
          `    const text = JSON.stringify(frame.params).includes(${JSON.stringify(marker)}) ? "prompt-received" : "prompt-missing";`,
          '    send({ method: "item/completed", params: { threadId: "thread-1", turnId: "turn-1", item: { type: "agentMessage", text } } });',
          '    send({ method: "turn/completed", params: { threadId: "thread-1", turn: { id: "turn-1", status: "completed" } } });',
          "  }",
          "}",
        ].join("\n"),
      }),
    );
    yield* Effect.logDebug("TASK-LOOP-DEBUG-LOG-CONTROL");
    const response = yield* runCodexTaskLoopChallenge({
      binaryPath,
      cwd: root,
      environment: { PATH: env.PATH, HOME: root },
      modelSelection: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
      prompt: marker,
      outputSchema: { type: "object" },
    });
    expect(response).toBe("prompt-received");
    const printed = logs.join("\n");
    expect(printed).toContain("TASK-LOOP-DEBUG-LOG-CONTROL");
    expect(printed).not.toContain(marker);
  }).pipe(
    Effect.scoped,
    Effect.provideService(References.MinimumLogLevel, "Debug"),
    Effect.withLogger(logger),
    Effect.provide(NodeServices.layer),
  );
});
