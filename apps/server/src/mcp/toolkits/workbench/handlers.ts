import {
  OrchestratorMcpFailure,
  WorkbenchControlInput,
  WorkbenchPatchSpecInput,
  WorkbenchStartWaveInput,
  WorkbenchRpcError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Workbench from "../../../workbench/WorkbenchService.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { readCaller } from "../../threadAccess.ts";
import { WorkbenchToolkit } from "./tools.ts";

const caller = Effect.gen(function* () {
  const { scope } = yield* readCaller();
  const { thread } = yield* McpInvocationContext.requireThreadScope(scope, "Workbench");
  return { threadId: thread.threadId, service: yield* Workbench.WorkbenchService };
});
const json = Schema.decodeUnknownEffect(Schema.Json);
const isMcpFailure = Schema.is(OrchestratorMcpFailure);
const isWorkbenchError = Schema.is(WorkbenchRpcError);
const failed = (e: unknown) =>
  isMcpFailure(e)
    ? e
    : new OrchestratorMcpFailure({
        code:
          isWorkbenchError(e) && e.code === "forbidden" ? "capability_denied" : "invalid_request",
        message: isWorkbenchError(e) ? e.message : "Invalid workbench request.",
      });
// Explain nested shapes on a bad call, keeping detailed examples out of every thread's tool list.
const invalidPatch = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Supply blockId, expectedBlockVersion (0 to add) and value {kind,content}. Use single-line text for a goal, {conclusion,rationale} for a decision, {title,task,dependsOn} for a slice, or {claim,source} for evidence. Sources use kind git (sha,path,line), web (url) or artifact (artifactId).",
  });
const invalidWave = () =>
  new OrchestratorMcpFailure({
    code: "invalid_request",
    message:
      "Supply requestId with kind probe, council, build or arena and intent, or waveId, expectedRevision and a control command. Targets use kind spec, block (blockId) or diff (optional baseSha and headSha). Overrides accept participants [{instanceId,model}], instructions, skillRefs, budget and requireDiversity. For build use overrides.slices [{id,title,task,dependsOn,allowedPaths?,model?,skillRefs?}], gate {executable,args}, challenge and maxAutoFixRounds. Arena accepts 2–3 participants and a gate. Build and Arena require user confirmation.",
  });
const decodePatch = Schema.decodeUnknownEffect(WorkbenchPatchSpecInput);
const decodeWave = Schema.decodeUnknownEffect(
  Schema.Union([WorkbenchStartWaveInput, WorkbenchControlInput]),
);

export const layer = McpToolAccess.toLayer(WorkbenchToolkit, {
  t3_spec_read: McpToolAccess.readsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, service } = yield* caller;
      return yield* json(yield* service.readForAgent(threadId, input.artifactId, input.byteOffset));
    }).pipe(Effect.mapError(failed)),
  ),
  t3_spec_propose: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, service } = yield* caller;
      const patch = yield* decodePatch({ ...input, threadId }, { onExcessProperty: "error" }).pipe(
        Effect.mapError(invalidPatch),
      );
      if ("kind" in patch.patch) return yield* invalidPatch();
      return yield* json(yield* service.patchSpec(patch, false));
    }).pipe(Effect.mapError(failed)),
  ),
  t3_wave: McpToolAccess.actsAsCaller((input) =>
    Effect.gen(function* () {
      const { threadId, service } = yield* caller;
      if (!input.request) return yield* json(yield* service.readForAgent(threadId));
      const request = yield* decodeWave(
        { ...input.request, threadId },
        { onExcessProperty: "error" },
      ).pipe(Effect.mapError(invalidWave));
      return yield* json(
        "command" in request
          ? yield* service.control(request, false)
          : yield* service.startWave(request, false),
      );
    }).pipe(Effect.mapError(failed)),
  ),
});
