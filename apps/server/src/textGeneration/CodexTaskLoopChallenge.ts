import { TextGenerationError } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { isolatedGenerationEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import { compareSemverVersions, parseSemver } from "@t3tools/shared/semver";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { getCodexServiceTierOptionValue } from "../codexModelOptions.ts";
import { withCodexAppServerClient } from "../provider/CodexProvider.ts";

const empty = Schema.Array(Schema.Unknown).check(Schema.isMaxLength(0));
const decodeThread = Schema.decodeUnknownEffect(
  Schema.Struct({
    isolatedDynamicTools: Schema.Literal(true),
    thread: Schema.Struct({
      id: Schema.NonEmptyString,
      ephemeral: Schema.Literal(true),
      environments: empty,
    }),
    instructionSources: empty,
    model: Schema.String,
    approvalPolicy: Schema.Literal("never"),
    sandbox: Schema.Struct({
      type: Schema.Literal("readOnly"),
      networkAccess: Schema.Literal(false),
    }),
  }),
);
const decodeTurn = Schema.decodeUnknownEffect(
  Schema.Struct({
    turn: Schema.Struct({ id: Schema.NonEmptyString }),
  }),
);
const decodeItem = Schema.decodeUnknownEffect(
  Schema.Struct({
    threadId: Schema.String,
    turnId: Schema.String,
    item: Schema.Struct({
      type: Schema.Literals(["agentMessage", "userMessage", "reasoning"]),
      text: Schema.optionalKey(Schema.String),
    }),
  }),
);
const decodeCompleted = Schema.decodeUnknownEffect(
  Schema.Struct({
    threadId: Schema.String,
    turn: Schema.Struct({ id: Schema.String, status: Schema.Literal("completed") }),
  }),
);

// Even read-only `codex exec` advertises built-ins. Only the native isolated protocol
// acknowledges the absence of tools *before* any untrusted prompt is sent.
export const runCodexTaskLoopChallenge = Effect.fn("runCodexTaskLoopChallenge")(
  function* (input: {
    readonly binaryPath: string;
    readonly homePath?: string | undefined;
    readonly managedArgs?: string | undefined;
    readonly environment: NodeJS.ProcessEnv;
    readonly cwd: string;
    readonly modelSelection: ModelSelection;
    readonly prompt: string;
    readonly outputSchema: unknown;
  }) {
    const { modelSelection, cwd } = input;
    const { client, initialize } = yield* withCodexAppServerClient({
      binaryPath: input.binaryPath,
      homePath: input.homePath,
      launchArgs: [
        input.managedArgs ?? "",
        "-c features.hooks=false -c features.codex_hooks=false -c features.plugins=false",
        "-c features.apps=false -c features.connectors=false -c features.skip_host_skill_discovery=true",
        "-c analytics.enabled=false -c notify=[]",
      ].join(" "),
      cwd,
      environment: isolatedGenerationEnvironment(input.environment, "codex"),
      extendEnv: false,
    });
    const version = initialize.userAgent.match(/\/([^\s]+)/)?.[1];
    const refused = () =>
      new TextGenerationError({
        operation: "generateTaskLoopChallenge",
        detail: "Codex did not confirm an isolated, tool-free turn on the selected model.",
      });
    if (!version || !parseSemver(version) || compareSemverVersions(version, "0.179.0") < 0)
      return yield* refused();
    // The generated client schema predates isolatedDynamicTools and strips unknown fields.
    const opened = yield* client.raw
      .request("thread/start", {
        cwd,
        model: modelSelection.model,
        allowProviderModelFallback: false,
        ephemeral: true,
        environments: [],
        isolatedDynamicTools: true,
        dynamicTools: [],
        baseInstructions: "",
        developerInstructions: "",
        approvalPolicy: "never",
        sandbox: "read-only",
      })
      .pipe(Effect.flatMap(decodeThread));
    if (opened.model !== modelSelection.model) return yield* refused();
    const threadId = opened.thread.id;
    const { turn } = yield* client.raw
      .request("turn/start", {
        threadId,
        input: [{ type: "text", text: input.prompt, text_elements: [] }],
        outputSchema: input.outputSchema,
        effort: getModelSelectionStringOptionValue(modelSelection, "reasoningEffort"),
        serviceTier: getCodexServiceTierOptionValue(modelSelection),
      })
      .pipe(Effect.flatMap(decodeTurn));
    let answer: string | undefined;
    yield* client.raw.notifications.pipe(
      Stream.takeUntil((event) => event.method === "turn/completed"),
      Stream.runForEach(
        Effect.fnUntraced(function* (event) {
          if (event.method === "item/completed") {
            const item = yield* decodeItem(event.params);
            if (item.threadId !== threadId || item.turnId !== turn.id) return yield* refused();
            if (item.item.type === "agentMessage") answer = item.item.text;
          } else if (event.method === "turn/completed") {
            const done = yield* decodeCompleted(event.params);
            if (done.threadId !== threadId || done.turn.id !== turn.id) return yield* refused();
          }
        }),
      ),
      Effect.raceFirst(
        client.raw.requests.pipe(Stream.runHead, Effect.andThen(Effect.fail(refused()))),
      ),
      Effect.raceFirst(client.awaitTermination),
    );
    if (!answer || Buffer.byteLength(answer) > 256 * 1024) return yield* refused();
    return answer;
  },
  Effect.scoped,
  Effect.mapError(
    (cause) =>
      new TextGenerationError({
        operation: "generateTaskLoopChallenge",
        detail: "The Codex tool-free generation request failed.",
        cause,
      }),
  ),
);
