import * as Schema from "effect/Schema";
import {
  IsoDateTime,
  NonNegativeInt,
  PositiveInt,
  ProjectId,
  RunId,
  ThreadId,
  TrimmedNonEmptyString,
} from "./baseSchemas.ts";
import { ModelSelection } from "./modelSelection.ts";
import { ProviderInstanceId } from "./providerInstance.ts";

const Id = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const Text = TrimmedNonEmptyString.check(Schema.isMaxLength(8192));
const Ids = Schema.Array(Id);
const Strings = Schema.Array(Text);
const Slot = Schema.NullOr(ModelSelection);
const Diversity = Schema.Literals(["prefer", "require"]);
const Habits = Schema.String.check(Schema.isMaxLength(2048));
export const WorkbenchPreferences = Schema.Struct({
  models: Schema.Struct({ execute: Slot, challenge: Slot, explore: Slot }),
  habits: Schema.optionalKey(Habits),
  diversity: Diversity,
});
export type WorkbenchPreferences = typeof WorkbenchPreferences.Type;
export const DEFAULT_WORKBENCH_PREFERENCES: WorkbenchPreferences = {
  models: { execute: null, challenge: null, explore: null },
  diversity: "prefer",
};
export const WorkbenchPreferencesOverride = Schema.Struct({
  models: Schema.optionalKey(
    Schema.Struct({
      execute: Schema.optionalKey(Slot),
      challenge: Schema.optionalKey(Slot),
      explore: Schema.optionalKey(Slot),
    }),
  ),
  habits: Schema.optionalKey(Habits),
  diversity: Schema.optionalKey(Diversity),
});
export const ModelIdentity = Schema.Struct({
  instanceId: ProviderInstanceId,
  driver: Id,
  model: TrimmedNonEmptyString,
  publisher: Schema.optionalKey(Id),
  family: Schema.optionalKey(Id),
  confidence: Schema.Literals(["declared", "inferred", "unknown"]),
});
export type ModelIdentity = typeof ModelIdentity.Type;
export const SkillRef = Schema.Struct({ name: Id, path: Schema.optionalKey(Text) });
export type SkillRef = typeof SkillRef.Type;
export const ExecutionBudget = Schema.Struct({
  maxAttempts: PositiveInt.check(Schema.isLessThanOrEqualTo(64)),
  maxRounds: PositiveInt.check(Schema.isLessThanOrEqualTo(8)),
  timeoutMs: PositiveInt.check(Schema.isLessThanOrEqualTo(3600000)),
});
export type ExecutionBudget = typeof ExecutionBudget.Type;
export const BuildSlice = Schema.Struct({
  id: Id,
  title: Id,
  task: Text,
  dependsOn: Ids,
  allowedPaths: Schema.optionalKey(Strings),
  model: Schema.optionalKey(ModelSelection),
  skillRefs: Schema.optionalKey(Schema.Array(SkillRef).check(Schema.isMaxLength(16))),
});
export type BuildSlice = typeof BuildSlice.Type;
export const BuildGate = Schema.Struct({
  executable: Text.check(Schema.isPattern(/^[^\x00\r\n]+$/)),
  args: Schema.Array(
    Schema.String.check(Schema.isMaxLength(8192), Schema.isPattern(/^[^\x00]*$/)),
  ).check(Schema.isMaxLength(128)),
});
export type BuildGate = typeof BuildGate.Type;
export const WaveOverrides = Schema.Struct({
  includeDirty: Schema.optionalKey(Schema.Boolean),
  slices: Schema.optionalKey(
    Schema.Array(BuildSlice).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
  ),
  gate: Schema.optionalKey(BuildGate),
  challenge: Schema.optionalKey(ModelSelection),
  maxAutoFixRounds: Schema.optionalKey(NonNegativeInt.check(Schema.isLessThanOrEqualTo(2))),
  participants: Schema.optionalKey(
    Schema.Array(ModelSelection).check(Schema.isMinLength(1), Schema.isMaxLength(16)),
  ),
  instructions: Schema.optionalKey(Text),
  skillRefs: Schema.optionalKey(Schema.Array(SkillRef).check(Schema.isMaxLength(16))),
  budget: Schema.optionalKey(ExecutionBudget),
  requireDiversity: Schema.optionalKey(Schema.Boolean),
});
export type WaveOverrides = typeof WaveOverrides.Type;

const Sha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/));
export const EvidenceSource = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("git"), sha: Sha, path: Text, line: PositiveInt }),
  Schema.Struct({ kind: Schema.Literal("web"), url: Text }),
  Schema.Struct({ kind: Schema.Literal("artifact"), artifactId: Id }),
]);
export type EvidenceSource = typeof EvidenceSource.Type;
export const FindingEvidence = Schema.Struct({ claim: Text, source: EvidenceSource });
export type FindingEvidence = typeof FindingEvidence.Type;
export const Evidence = Schema.Struct({
  ...FindingEvidence.fields,
  attemptId: Id,
  observedAt: IsoDateTime,
});
export type Evidence = typeof Evidence.Type;
const goal = { kind: Schema.Literal("goal"), content: Text.check(Schema.isPattern(/^[^\r\n]+$/)) };
const decision = {
  kind: Schema.Literal("decision"),
  content: Schema.Struct({
    conclusion: Text,
    rationale: Text,
    sourceWaveId: Schema.optionalKey(Id),
    sourceRef: Schema.optionalKey(Id),
  }),
};
const evidence = { kind: Schema.Literal("evidence"), content: Evidence };
const slice = {
  kind: Schema.Literal("slice"),
  content: Schema.Struct({
    title: Id,
    task: Text,
    dependsOn: Ids,
    allowedPaths: Schema.optionalKey(Strings),
    statusRef: Schema.optionalKey(Id),
  }),
};
export const SpecContent = Schema.Union([
  Schema.Struct(goal),
  Schema.Struct(decision),
  Schema.Struct(evidence),
  Schema.Struct(slice),
]);
export type SpecContent = typeof SpecContent.Type;
const BlockFields = {
  blockId: Id,
  blockVersion: PositiveInt,
  lockedByHuman: Schema.Boolean,
  order: NonNegativeInt,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
};
export const SpecBlock = Schema.Union([
  Schema.Struct({ ...BlockFields, ...goal }),
  Schema.Struct({ ...BlockFields, ...decision }),
  Schema.Struct({ ...BlockFields, ...evidence }),
  Schema.Struct({ ...BlockFields, ...slice }),
]);
export type SpecBlock = typeof SpecBlock.Type;
export const Spec = Schema.Struct({
  id: Id,
  projectId: ProjectId,
  ownerThreadId: ThreadId,
  title: Text,
  specRevision: NonNegativeInt,
  blocks: Schema.Array(SpecBlock),
});
export type Spec = typeof Spec.Type;
export const SpecPatch = Schema.Struct({
  blockId: Id,
  expectedBlockVersion: NonNegativeInt,
  value: Schema.optionalKey(SpecContent),
  order: Schema.optionalKey(NonNegativeInt),
  lockedByHuman: Schema.optionalKey(Schema.Boolean),
  rationale: Schema.optionalKey(Text),
});
export type SpecPatch = typeof SpecPatch.Type;
export const SpecProposal = Schema.Struct({
  proposalId: Id,
  specId: Id,
  blockId: Id,
  expectedBlockVersion: NonNegativeInt,
  proposedContent: SpecContent,
  order: Schema.optionalKey(NonNegativeInt),
  rationale: Text,
  sourceWaveId: Schema.optionalKey(Id),
  status: Schema.Literals(["pending", "accepted", "rejected"]),
});
export type SpecProposal = typeof SpecProposal.Type;
export const SpecChange = Schema.Struct({
  specId: Id,
  author: Schema.Literals(["human", "agent", "probe", "council"]),
  fromRevision: NonNegativeInt,
  toRevision: NonNegativeInt,
  changedBlockIds: Ids,
  at: IsoDateTime,
});
export type SpecChange = typeof SpecChange.Type;

export const Opinion = Schema.Struct({
  option: Id,
  rationale: Text,
  claims: Schema.Array(
    Schema.Struct({
      claim: Text,
      source: Schema.optionalKey(EvidenceSource),
      stance: Schema.Literals(["support", "oppose", "risk"]),
    }),
  ).check(Schema.isMaxLength(32)),
  openQuestions: Strings.check(Schema.isMaxLength(16)),
});
export type Opinion = typeof Opinion.Type;
const ClaimRef = Schema.Struct({ opinionRef: Id, claimIndex: NonNegativeInt });
export const CouncilSummary = Schema.Struct({
  unanimous: Schema.Boolean,
  blindSpots: Strings,
  openQuestions: Strings,
  minorityRefs: Ids,
  options: Schema.Array(
    Schema.Struct({
      option: Id,
      reasons: Strings,
      objections: Schema.optionalKey(Strings),
      opinionRefs: Ids,
      claims: Schema.Array(ClaimRef),
    }),
  ),
  participants: Schema.Array(
    Schema.Struct({
      slotId: Id,
      attemptId: Id,
      status: Schema.Literals(["complete", "missing"]),
      opinionRef: Schema.optionalKey(Id),
    }),
  ),
});
export type CouncilSummary = typeof CouncilSummary.Type;
export const WaveTarget = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("spec") }),
  Schema.Struct({ kind: Schema.Literal("block"), blockId: Id }),
  Schema.Struct({
    kind: Schema.Literal("diff"),
    baseSha: Schema.optionalKey(Sha),
    headSha: Schema.optionalKey(Sha),
  }),
]);
export type WaveTarget = typeof WaveTarget.Type;
export const FrozenInput = Schema.Struct({
  specRevision: NonNegativeInt,
  blockVersions: Schema.Record(Schema.String, PositiveInt),
  sourceRefs: Schema.Array(EvidenceSource),
  artifactIds: Ids,
  reads: Ids,
  target: WaveTarget,
});
export type FrozenInput = typeof FrozenInput.Type;
export const WaveKind = Schema.Literals(["probe", "council", "build", "arena"]);
export type WaveKind = typeof WaveKind.Type;
export const WaitReason = Schema.Literals([
  "user_decision",
  "approval",
  "worker_input",
  "input_changed",
  "merge_conflict",
  "parent_busy",
  "cleanup_pending",
  "parent_changed",
  "budget_exhausted",
  "paused",
]);
export type WaitReason = typeof WaitReason.Type;
const states = ["queued", "running", "waiting", "succeeded", "failed", "cancelled"] as const;
export const Candidate = Schema.Struct({
  id: Id,
  waveId: Id,
  attemptId: Id,
  repositories: Schema.Array(
    Schema.Struct({ repoId: Id, baseSha: Sha, sealedSha: Sha, ref: Text }),
  ),
  diffStats: Schema.optionalKey(
    Schema.Struct({
      filesChanged: NonNegativeInt,
      additions: NonNegativeInt,
      deletions: NonNegativeInt,
    }),
  ),
  patchArtifactId: Schema.optionalKey(Id),
  gateSummary: Schema.optionalKey(Text),
  auditSummary: Schema.optionalKey(Text),
});
export type Candidate = typeof Candidate.Type;
export const AuditFinding = Schema.Struct({
  severity: Schema.Literals(["p0", "p1", "p2"]),
  file: Text,
  line: Schema.optionalKey(PositiveInt),
  title: Id,
  evidence: Text,
  suggestion: Text,
  fingerprint: Id,
});
export type AuditFinding = typeof AuditFinding.Type;
const GateState = Schema.Struct({
  command: BuildGate,
  status: Schema.Literals(["pending", "approval", "running", "passed", "failed", "unknown"]),
  cwd: Schema.optionalKey(Text),
  sha: Schema.optionalKey(Sha),
  outputBytes: Schema.optionalKey(NonNegativeInt),
  artifactId: Schema.optionalKey(Id),
  exitCode: Schema.optionalKey(Schema.Int),
  digest: Schema.optionalKey(Sha),
});
export const ArenaState = Schema.Struct({
  baseSha: Sha,
  frozenInputSha: Schema.optionalKey(Sha),
  participants: Schema.Array(
    Schema.Struct({
      slotId: Id,
      model: ModelSelection,
      candidateId: Schema.optionalKey(Id),
      gate: GateState,
      summary: Schema.optionalKey(Text),
    }),
  ),
  candidates: Schema.Array(Candidate),
  winnerId: Schema.optionalKey(Id),
  publishedId: Schema.optionalKey(Id),
  cleanupPending: Schema.optionalKey(Strings),
  error: Schema.optionalKey(Text),
});
export type ArenaState = typeof ArenaState.Type;
export const BuildState = Schema.Struct({
  slices: Schema.Array(Schema.Struct({ id: Id, title: Id, dependsOn: Ids, model: ModelSelection })),
  challenge: ModelSelection,
  candidates: Schema.Array(Candidate),
  candidateId: Schema.optionalKey(Id),
  gate: GateState,
  audit: Schema.optionalKey(
    Schema.Struct({
      sha: Sha,
      artifactId: Id,
      blocking: NonNegativeInt,
      waived: Schema.optionalKey(Schema.Boolean),
    }),
  ),
  fixRound: NonNegativeInt,
  maxAutoFixRounds: NonNegativeInt,
  conflict: Schema.optionalKey(Schema.Struct({ worktreePath: Text, files: Strings })),
  cleanupPending: Schema.optionalKey(Strings),
  error: Schema.optionalKey(Text),
});
export type BuildState = typeof BuildState.Type;
export const Wave = Schema.Struct({
  id: Id,
  specId: Id,
  parentThreadId: ThreadId,
  kind: WaveKind,
  intent: Text,
  input: FrozenInput,
  status: Schema.Literals(states),
  waitReasons: Schema.Array(WaitReason),
  publishOutcome: Schema.Literals(["none", "published", "partial", "patch_kept", "conflict"]),
  revision: PositiveInt,
  round: PositiveInt,
  budget: ExecutionBudget,
  createdAt: IsoDateTime,
  updatedAt: IsoDateTime,
  completedAt: Schema.optionalKey(IsoDateTime),
  summary: Schema.optionalKey(CouncilSummary),
  build: Schema.optionalKey(BuildState),
  arena: Schema.optionalKey(ArenaState),
  diversityUnverified: Schema.optionalKey(Schema.Boolean),
});
export type Wave = typeof Wave.Type;
export const Attempt = Schema.Struct({
  id: Id,
  waveId: Id,
  slotId: Id,
  generation: PositiveInt,
  round: PositiveInt,
  input: FrozenInput,
  model: Schema.optionalKey(ModelSelection),
  modelIdentity: Schema.optionalKey(ModelIdentity),
  childThreadId: Schema.optionalKey(ThreadId),
  runId: Schema.optionalKey(RunId),
  status: Schema.Literals([...states, "stale"]),
  resultRef: Schema.optionalKey(Id),
  candidateId: Schema.optionalKey(Id),
  stage: Schema.optionalKey(
    Schema.Literals([
      "freeze",
      "slice",
      "compose",
      "resolve",
      "gate",
      "audit",
      "fix",
      "publish",
      "dispose",
    ]),
  ),
  worktreePath: Schema.optionalKey(Text),
  baseSha: Schema.optionalKey(Sha),
  readOnly: Schema.Literals([
    "isolated",
    "codex_sandbox",
    "claude_tools",
    "acp_readonly",
    "no_tools",
  ]),
  error: Schema.optionalKey(Text),
  startedAt: Schema.optionalKey(IsoDateTime),
  completedAt: Schema.optionalKey(IsoDateTime),
});
export type Attempt = typeof Attempt.Type;
export const PendingAction = Schema.Struct({
  actionId: Id,
  candidateId: Schema.optionalKey(Id),
  kind: Schema.Literals([
    "accept_spec_patch",
    "resolve_decision",
    "execute_gate",
    "choose_candidate",
    "publish_checkout",
    "request_capability",
  ]),
  digest: Sha,
  waveId: Schema.optionalKey(Id),
  proposalId: Schema.optionalKey(Id),
  blockId: Schema.optionalKey(Id),
});
export type PendingAction = typeof PendingAction.Type;
