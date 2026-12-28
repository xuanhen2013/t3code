import { assert, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import { createModelSelection } from "@t3tools/shared/model";
import * as Effect from "effect/Effect";

import { COPILOT_TEST_LAYER, FakeCopilotRuntime } from "./fakeCopilotSdk.ts";
import {
  CopilotSdk,
  type CopilotClientInput,
  type CopilotMessageOptions,
  type CopilotSessionOptions,
} from "./sdk.ts";
import { makeCopilotTextGeneration } from "./textGeneration.ts";

const MODEL = createModelSelection(ProviderInstanceId.make("copilot-test"), "gpt-5.4");
const PROMPT = "Challenge this solution without tools.";

const makeHarness = Effect.fn("CopilotTextGeneration.test.makeHarness")(function* (
  environment: NodeJS.ProcessEnv = {},
  response = "A raw response, not JSON.\n",
) {
  const host = yield* ProviderHost.ProviderHost;
  const cwd = host.paths.baseDir;
  const runtime = new FakeCopilotRuntime();
  const opens: Array<CopilotClientInput> = [];
  const completions: Array<{
    options: CopilotSessionOptions;
    message: CopilotMessageOptions;
  }> = [];
  const textGeneration = yield* makeCopilotTextGeneration(
    { enabled: true, binaryPath: "copilot", customModels: [] },
    { HOME: cwd, COPILOT_HOME: cwd, PATH: "/test-only", LANG: "C", ...environment },
  ).pipe(
    Effect.provideService(CopilotSdk, {
      open: (input) =>
        Effect.sync(() => {
          opens.push(input);
          return {
            ...runtime.client,
            complete: async (options, message) => {
              completions.push({ options, message });
              return response;
            },
          };
        }),
    }),
  );
  return { cwd, runtime, textGeneration, opens, completions };
});

const provide = Effect.provide(COPILOT_TEST_LAYER);

it.effect("runs a native-login challenge through an isolated, tool-free completion", () =>
  Effect.gen(function* () {
    const response = "  Unparsed challenge response: {not JSON}\n";
    const h = yield* makeHarness(
      {
        NODE_OPTIONS: "--no-warnings",
        NODE_AUTH_TOKEN: "synthetic-publish-token",
        NPM_TOKEN: "synthetic-npm-token",
        OPENAI_API_KEY: "synthetic-other-provider-key",
        T3_MCP_BEARER_TOKEN: "synthetic-mcp-token",
      },
      response,
    );

    assert.isDefined(h.textGeneration.generateTaskLoopChallenge);
    const result = yield* h.textGeneration.generateTaskLoopChallenge!({
      cwd: h.cwd,
      prompt: PROMPT,
      modelSelection: MODEL,
    });

    assert.strictEqual(result, response);
    assert.lengthOf(h.opens, 1);
    assert.deepEqual(h.opens[0]?.environment, {
      HOME: h.cwd,
      COPILOT_HOME: h.cwd,
      PATH: "/test-only",
      LANG: "C",
    });
    assert.strictEqual(h.opens[0]?.cwd, h.cwd);
    assert.lengthOf(h.completions, 1);
    const completion = h.completions[0]!;
    assert.deepEqual(completion.message, { prompt: PROMPT });
    assert.strictEqual(completion.options.workingDirectory, h.cwd);
    assert.strictEqual(completion.options.model, "gpt-5.4");
    assert.strictEqual(completion.options.enableConfigDiscovery, false);
    assert.deepEqual(completion.options.tools, { availableTools: [] });
    assert.deepEqual(completion.options.mcp, { disabledServers: ["github-mcp-server"] });
    assert.deepEqual(completion.options.skills, { enabled: false });
    assert.deepEqual(completion.options.hooks, {
      enableRepositoryHooks: false,
      enableHostHooks: false,
    });
    assert.deepEqual(completion.options.instructions, { skipCustomInstructions: true });
    assert.deepEqual(completion.options.state, {
      memory: { enabled: false },
      infiniteSessions: { enabled: false },
      skipEmbeddingRetrieval: true,
      enableCrossSessionStore: false,
    });
    assert.lengthOf(h.runtime.sessions, 0);
    assert.deepEqual(h.runtime.accountCalls, []);
  }).pipe(Effect.scoped, provide),
);

it.effect.each([
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "COPILOT_GITHUB_TOKEN",
  "gh_token",
  "COPILOT_PROVIDER_BASE_URL",
  "COPILOT_PROVIDERS_CONFIG",
  "COPILOT_MODEL",
])("does not expose a challenge when %s selects an explicit credential or backend", (name) =>
  Effect.gen(function* () {
    const h = yield* makeHarness({ [name]: "synthetic-value" });
    assert.isUndefined(h.textGeneration.generateTaskLoopChallenge);
    assert.lengthOf(h.opens, 0);
    assert.lengthOf(h.completions, 0);
  }).pipe(Effect.scoped, provide),
);

it.effect.each(["auto", "default", "custom/model"])(
  "rejects the model %s before opening the SDK",
  (model) =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      const error = yield* h.textGeneration.generateTaskLoopChallenge!({
        cwd: h.cwd,
        prompt: PROMPT,
        modelSelection: createModelSelection(ProviderInstanceId.make("copilot-test"), model),
      }).pipe(Effect.flip);

      assert.strictEqual(error.operation, "generateTaskLoopChallenge");
      assert.lengthOf(h.opens, 0);
      assert.lengthOf(h.completions, 0);
    }).pipe(Effect.scoped, provide),
);

it.effect("rejects an empty challenge response", () =>
  Effect.gen(function* () {
    const h = yield* makeHarness({}, " \n");
    const error = yield* h.textGeneration.generateTaskLoopChallenge!({
      cwd: h.cwd,
      prompt: PROMPT,
      modelSelection: MODEL,
    }).pipe(Effect.flip);

    assert.strictEqual(error.operation, "generateTaskLoopChallenge");
    assert.include(error.detail, "empty output");
    assert.lengthOf(h.completions, 1);
  }).pipe(Effect.scoped, provide),
);
