import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import {
  Attempt,
  FindingEvidence,
  SpecContent,
  PendingAction,
  Spec,
  SpecBlock,
  SpecPatch,
  SpecProposal,
  Wave,
  WaveKind,
  WaveOverrides,
  WaveTarget,
} from "./workbench.ts";

export const WORKBENCH_WS_METHODS = {
  workbenchGet: "workbench.get",
  workbenchSubscribe: "workbench.subscribe",
  workbenchPatchSpec: "workbench.patchSpec",
  workbenchStartWave: "workbench.startWave",
  workbenchControl: "workbench.control",
  workbenchResolveAction: "workbench.resolveAction",
  workbenchReadArtifact: "workbench.readArtifact",
} as const;

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Request = { threadId: ThreadId, requestId: Id };
export const WorkbenchGetInput = Schema.Struct({ threadId: ThreadId });
export type WorkbenchGetInput = typeof WorkbenchGetInput.Type;
const { input: _waveInput, ...waveFields } = Wave.fields;
const { input: _attemptInput, ...attemptFields } = Attempt.fields;
export const WaveSummary = Schema.Struct({
  ...waveFields,
  target: WaveTarget,
  artifactIds: Schema.Array(Id),
});
export type WaveSummary = typeof WaveSummary.Type;
export const AttemptSummary = Schema.Struct(attemptFields);
export type AttemptSummary = typeof AttemptSummary.Type;
export const WorkbenchGetResult = Schema.Struct({
  threadId: ThreadId,
  seq: NonNegativeInt,
  spec: Schema.NullOr(Spec),
  proposals: Schema.Array(SpecProposal),
  waves: Schema.Array(WaveSummary),
  attempts: Schema.Array(AttemptSummary),
  actions: Schema.Array(PendingAction),
});
export type WorkbenchGetResult = typeof WorkbenchGetResult.Type;
export const WorkbenchIndexEntry = Schema.Struct({
  threadId: ThreadId,
  hasSpec: Schema.Boolean,
  activeWaveCount: NonNegativeInt,
  pendingActionCount: NonNegativeInt,
  updatedAt: IsoDateTime,
});
export type WorkbenchIndexEntry = typeof WorkbenchIndexEntry.Type;
export const WorkbenchSubscribeInput = Schema.Struct({ threadId: Schema.optionalKey(ThreadId) });
export type WorkbenchSubscribeInput = typeof WorkbenchSubscribeInput.Type;
export const WorkbenchFrame = Schema.Union([
  Schema.Struct({
    type: Schema.Literal("index"),
    seq: NonNegativeInt,
    entries: Schema.Array(WorkbenchIndexEntry),
  }),
  Schema.Struct({
    type: Schema.Literal("index_delta"),
    seq: NonNegativeInt,
    entry: WorkbenchIndexEntry,
  }),
  Schema.Struct({ type: Schema.Literal("snapshot"), state: WorkbenchGetResult }),
  Schema.Struct({
    type: Schema.Literal("delta"),
    threadId: ThreadId,
    seq: PositiveInt,
    spec: Schema.optionalKey(Spec),
    wave: Schema.optionalKey(WaveSummary),
    attempts: Schema.optionalKey(Schema.Array(AttemptSummary)),
    proposals: Schema.optionalKey(Schema.Array(SpecProposal)),
    actions: Schema.optionalKey(Schema.Array(PendingAction)),
  }),
]);
export type WorkbenchFrame = typeof WorkbenchFrame.Type;
export const WorkbenchPatchSpecInput = Schema.Struct({
  ...Request,
  patch: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("export_markdown") }),
    Schema.Struct({
      kind: Schema.Literal("rename"),
      title: Spec.fields.title,
      expectedTitle: Spec.fields.title,
    }),
    Schema.Struct({
      kind: Schema.Literal("delete"),
      blockId: Id,
      expectedBlockVersion: PositiveInt,
    }),
    Schema.Struct({
      ...SpecPatch.fields,
      // Manual citations have no worker. The server stamps provenance on acceptance.
      value: Schema.optionalKey(
        Schema.Union([
          SpecContent,
          Schema.Struct({ kind: Schema.Literal("evidence"), content: FindingEvidence }),
        ]),
      ),
    }),
  ]),
});
export type WorkbenchPatchSpecInput = typeof WorkbenchPatchSpecInput.Type;
export const WorkbenchStartWaveInput = Schema.Struct({
  ...Request,
  kind: WaveKind,
  intent: Wave.fields.intent,
  target: Schema.optionalKey(WaveTarget),
  overrides: Schema.optionalKey(WaveOverrides),
});
export type WorkbenchStartWaveInput = typeof WorkbenchStartWaveInput.Type;
export const WorkbenchControlInput = Schema.Struct({
  ...Request,
  waveId: Id,
  expectedRevision: PositiveInt,
  command: Schema.Literals([
    "pause",
    "resume",
    "cancel",
    "retry",
    "next_round",
    "resolve_conflict",
    "check_resolution",
    "cleanup",
    "rechoose",
  ]),
  slotId: Schema.optionalKey(Id),
});
export type WorkbenchControlInput = typeof WorkbenchControlInput.Type;
export const WorkbenchResolveActionInput = Schema.Struct({
  ...Request,
  ...PendingAction.fields,
  arena: Schema.optionalKey(
    Schema.Struct({
      participants: WaveOverrides.fields.participants,
      includeDirty: WaveOverrides.fields.includeDirty,
    }),
  ),
  decision: Schema.Literals(["accept", "reject"]),
  option: Schema.optionalKey(Id),
  customDecision: Schema.optionalKey(Wave.fields.intent),
  rationale: Schema.optionalKey(Wave.fields.intent),
});
export type WorkbenchResolveActionInput = typeof WorkbenchResolveActionInput.Type;
export const WorkbenchMutationResult = Schema.Struct({
  seq: NonNegativeInt,
  specRevision: NonNegativeInt,
  block: Schema.optionalKey(SpecBlock),
  proposal: Schema.optionalKey(SpecProposal),
  wave: Schema.optionalKey(WaveSummary),
  markdown: Schema.optionalKey(Schema.String),
});
export type WorkbenchMutationResult = typeof WorkbenchMutationResult.Type;
export const WorkbenchArtifactKind = Schema.Literals([
  "evidence",
  "opinion",
  "audit",
  "gate_log",
  "diff",
  "candidate_diff",
]);
export type WorkbenchArtifactKind = typeof WorkbenchArtifactKind.Type;
export const WorkbenchReadArtifactInput = Schema.Struct({
  threadId: ThreadId,
  artifactId: Id,
  kind: WorkbenchArtifactKind,
  byteOffset: Schema.optionalKey(NonNegativeInt),
  byteLimit: Schema.optionalKey(PositiveInt),
});
export type WorkbenchReadArtifactInput = typeof WorkbenchReadArtifactInput.Type;
export const WorkbenchReadArtifactResult = Schema.Struct({
  artifactId: Id,
  kind: WorkbenchArtifactKind,
  text: Schema.String,
  byteOffset: NonNegativeInt,
  nextByteOffset: NonNegativeInt,
  totalBytes: NonNegativeInt,
  eof: Schema.Boolean,
});
export type WorkbenchReadArtifactResult = typeof WorkbenchReadArtifactResult.Type;

export class WorkbenchRpcError extends Schema.TaggedError<WorkbenchRpcError>()(
  "WorkbenchRpcError",
  {
    code: Schema.Literals([
      "not_found",
      "invalid_request",
      "request_reused",
      "revision_conflict",
      "invalid_state",
      "forbidden",
      "unavailable",
      "budget_exhausted",
    ]),
    message: Schema.String,
    currentRevision: Schema.optionalKey(NonNegativeInt),
    conflict: Schema.optionalKey(
      Schema.Struct({
        base: Schema.NullOr(SpecBlock),
        current: Schema.NullOr(SpecBlock),
        proposed: SpecPatch,
      }),
    ),
  },
) {}
