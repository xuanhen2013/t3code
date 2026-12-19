import {
  type ModelIdentity,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
  type Spec,
  type SpecBlock,
  SpecContent,
  type SpecChange,
  type SpecPatch,
  type SpecProposal,
  WorkbenchRpcError,
  isProviderAvailable,
  resolveReportedProviderEnabled,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";

const families = [
  ["openai", /^(gpt|o[134]|codex)(?:[-.\d]|$)/],
  ["anthropic", /^(claude)(?:[-.\d]|$)/],
  ["google", /^(gemini|gemma)(?:[-.\d]|$)/],
  ["xai", /^(grok)(?:[-.\d]|$)/],
  ["deepseek", /^(deepseek)(?:[-.\d]|$)/],
  ["meta", /^(llama)(?:[-.\d]|$)/],
  ["alibaba", /^(qwen)(?:[-.\d]|$)/],
] as const;

export function modelIdentity(
  selection: ModelSelection,
  driver: string,
  declared?: { publisher: string; family?: string },
): ModelIdentity {
  const { instanceId, model } = selection;
  const base = { instanceId, driver, model };
  if (declared?.publisher.trim())
    return {
      ...base,
      ...declared,
      publisher: declared.publisher.trim().toLowerCase(),
      confidence: "declared",
    };
  const slug = model.toLowerCase().split("/").at(-1) ?? "";
  for (const [publisher, pattern] of families) {
    const family = pattern.exec(slug)?.[1];
    if (family) return { ...base, publisher, family, confidence: "inferred" };
  }
  return { ...base, confidence: "unknown" };
}

export function diversityRank(a: ModelIdentity, b: ModelIdentity) {
  if (a.confidence !== "unknown" && b.confidence !== "unknown") {
    if (a.publisher && b.publisher && a.publisher !== b.publisher) return 3;
    if (a.family && b.family && a.family !== b.family) return 2;
  }
  return a.instanceId !== b.instanceId || a.driver !== b.driver ? 1 : 0;
}
export function selectChallenge<T extends { identity: ModelIdentity }>(
  execute: ModelIdentity,
  pool: readonly T[],
  requireDiversity: boolean,
) {
  const candidate = [...pool].sort(
    (a, b) =>
      diversityRank(execute, b.identity) - diversityRank(execute, a.identity) ||
      Number(a.identity.model === execute.model) - Number(b.identity.model === execute.model),
  )[0];
  if (!candidate) return null;
  const rank = diversityRank(execute, candidate.identity);
  if (rank < 2 && requireDiversity) return null;
  return rank === 1
    ? { ...candidate, identity: { ...candidate.identity, confidence: "unknown" as const } }
    : candidate;
}
export function workbenchReadOnlyPolicy(
  driver: string,
  modes?: ServerProvider["supportedRuntimeModes"],
) {
  if (modes?.length && !modes.includes("approval-required")) return undefined;
  switch (driver) {
    case "codex":
      return "codex_sandbox";
    case "claudeAgent":
      return "claude_tools";
    case "antigravity":
      return "acp_readonly";
    default:
      return undefined;
  }
}

export function workbenchModelPool(
  settings: ServerSettings,
  projectId: ProjectId | null,
  providers: readonly ServerProvider[],
) {
  return providers.flatMap((provider) => {
    const { instanceId, driver } = provider;
    const configured =
      Object.hasOwn(settings.providerInstances, instanceId) ||
      (projectId !== null &&
        settings.projectSettingsOverrides[projectId]?.providerInstances?.[instanceId] !==
          undefined);
    if (
      !provider.enabled ||
      !provider.installed ||
      !isProviderAvailable(provider) ||
      provider.status !== "ready" ||
      provider.auth.status === "unauthenticated" ||
      (configured && !resolveReportedProviderEnabled(settings, projectId, provider))
    )
      return [];
    const hidden = settings.providerModelPreferences?.[instanceId]?.hiddenModels;
    const unavailable = new Set(
      provider.subProviders
        ?.filter((backend) => backend.unavailableReason)
        .map((backend) => backend.name),
    );
    return provider.models
      .filter(
        (m) =>
          !m.isLegacy &&
          !hidden?.includes(m.slug) &&
          (!m.subProvider || !unavailable.has(m.subProvider)),
      )
      .map((m) => {
        const selection = { instanceId, model: m.slug };
        return { selection, identity: modelIdentity(selection, driver), provider };
      });
  });
}

type WorkbenchModel = ReturnType<typeof workbenchModelPool>[number];

export function arenaModels(
  pool: readonly WorkbenchModel[],
  current: ModelSelection,
  preferences: ServerSettings["workbenchPreferences"],
  requireDiversity = preferences.diversity === "require",
) {
  const execute = preferences.models.execute ?? current;
  const lead = pool.find(
    ({ selection }) =>
      selection.instanceId === execute.instanceId && selection.model === execute.model,
  );
  const other = pool.filter((item) => item !== lead);
  const challenge =
    preferences.models.challenge ??
    (lead && selectChallenge(lead.identity, other, requireDiversity)?.selection);
  return challenge ? [execute, challenge] : [execute];
}

export function councilLead(
  pool: readonly WorkbenchModel[],
  current: ModelSelection,
  challenge: ModelSelection | null,
  execute: ModelSelection | null = null,
) {
  const find = (model: ModelSelection | null) =>
    pool.find(
      ({ selection }) =>
        selection.instanceId === model?.instanceId && selection.model === model.model,
    );
  // The project build model and the current thread can both use a provider with no
  // read-only policy. Prefer an eligible lead and keep a manual challenge paired.
  if (execute && find(execute)) return execute;
  const preferred = find(current);
  const challenger = find(challenge);
  if (preferred && preferred !== challenger) return current;
  return challenger
    ? selectChallenge(challenger.identity, pool, false)?.selection
    : pool[0]?.selection;
}

export function clipSpecText(text: string, limit = 3072): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length <= limit) return text;
  let end = Math.max(0, limit);
  while (end > 0 && (encoded[end]! & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(encoded.subarray(0, end));
}
function blockMarkdown(block: SpecBlock): string {
  const prefix = (block.lockedByHuman ? "🔒 " : "") + block.kind + " [" + block.blockId + "] ";
  switch (block.kind) {
    case "goal":
      return prefix + block.content;
    case "decision":
      return prefix + block.content.conclusion + ". " + block.content.rationale;
    case "slice": {
      const { title, task, dependsOn, allowedPaths, statusRef } = block.content;
      return (
        prefix + title + ". " + task + " " + JSON.stringify({ dependsOn, allowedPaths, statusRef })
      );
    }
    case "evidence":
      return prefix + block.content.claim + " " + JSON.stringify(block.content.source);
  }
}

export function specMarkdown(spec: Spec): string {
  return ["# " + spec.title, ...spec.blocks.map(blockMarkdown)].join("\n\n");
}

/** The read set covers only blocks actually included in the bounded input packet. */
export function specExcerpt(spec: Spec) {
  let text = clipSpecText("# " + spec.title);
  const encoder = new TextEncoder();
  let remaining = 3072 - encoder.encode(text).length;
  const blocks: SpecBlock[] = [];
  for (const block of spec.blocks) {
    if (remaining <= 2) break;
    const full = blockMarkdown(block);
    const part = clipSpecText(full, remaining - 2);
    if (!part) break;
    blocks.push(block);
    text += "\n\n" + part;
    remaining -= 2 + encoder.encode(part).length;
    if (part !== full) break;
  }
  return { text, blocks };
}

export const summarizeSpec = (spec: Spec) => specExcerpt(spec).text;
const sameContent = Schema.toEquivalence(SpecContent);
function intent(block: SpecContent): SpecContent {
  if (block.kind === "slice") {
    const { statusRef: _status, ...content } = block.content;
    return { kind: block.kind, content };
  }
  if (block.kind === "decision") {
    const { conclusion, rationale } = block.content;
    return { kind: block.kind, content: { conclusion, rationale } };
  }
  return block;
}

function invalid(message: string): never {
  throw new WorkbenchRpcError({ code: "invalid_request", message });
}
function checkDependencies(blocks: readonly SpecBlock[]) {
  const slices = new Map(
    blocks.filter((b) => b.kind === "slice").map((b) => [b.blockId, b.content.dependsOn]),
  );
  const visiting = new Set<string>();
  const done = new Set<string>();
  function visit(id: string) {
    if (done.has(id)) return;
    if (visiting.has(id) || !slices.has(id))
      invalid("Slice dependencies must reference existing slices without cycles.");
    visiting.add(id);
    for (const dep of slices.get(id)!) visit(dep);
    visiting.delete(id);
    done.add(id);
  }
  for (const id of slices.keys()) visit(id);
}
export interface SpecEdit {
  readonly spec: Spec;
  readonly block?: SpecBlock;
  readonly removed?: SpecBlock;
  readonly change?: SpecChange;
  readonly proposal?: SpecProposal;
}
export function applySpecPatch(
  spec: Spec,
  patch: SpecPatch,
  author: SpecChange["author"],
  at: string,
  proposalId: string,
  base: SpecBlock | null = null,
): SpecEdit {
  const { blockId, value, order, expectedBlockVersion } = patch;
  const current = spec.blocks.find((b) => b.blockId === blockId);
  if ((current?.blockVersion ?? 0) !== expectedBlockVersion)
    throw new WorkbenchRpcError({
      code: "revision_conflict",
      message: "This block has changed.",
      currentRevision: current?.blockVersion ?? 0,
      conflict: { base, current: current ?? null, proposed: patch },
    });
  if (!value && (!current || (order === undefined && patch.lockedByHuman === undefined)))
    invalid("A block edit is required.");
  if (current && value && current.kind !== value.kind) invalid("Block kind cannot change.");
  if (current?.kind === "evidence" && value) invalid("Evidence is append-only.");
  if (author === "agent" && patch.lockedByHuman !== undefined)
    invalid("Only a person can change a lock.");
  if (author === "agent" && current?.lockedByHuman) {
    const proposedContent =
      value ??
      ({ kind: current.kind, content: current.content } as SpecProposal["proposedContent"]);
    return {
      spec,
      proposal: {
        proposalId,
        blockId,
        specId: spec.id,
        expectedBlockVersion,
        proposedContent,
        ...(order === undefined ? {} : { order }),
        rationale: patch.rationale ?? "Proposed edit",
        status: "pending",
      },
    };
  }
  const content = value ?? current!;
  const lockedByHuman =
    author === "human" || author === "council"
      ? value !== undefined || order !== undefined || patch.lockedByHuman === true
      : false;
  const nextOrder = order ?? current?.order ?? (spec.blocks.at(-1)?.order ?? -1) + 1;
  const changedContent = !current || !sameContent(content, current);
  if (
    current &&
    !changedContent &&
    current.order === nextOrder &&
    current.lockedByHuman === lockedByHuman
  )
    return { spec, block: current };
  const block: SpecBlock = {
    ...content,
    blockId,
    blockVersion: expectedBlockVersion + 1,
    order: nextOrder,
    lockedByHuman,
    createdAt: current?.createdAt ?? at,
    updatedAt: at,
  };
  const blocks = [...spec.blocks.filter((b) => b.blockId !== blockId), block].sort(
    (a, b) => a.order - b.order || a.blockId.localeCompare(b.blockId),
  );
  if (block.kind === "slice") checkDependencies(blocks);
  const semantic =
    block.kind !== "evidence" && (!current || !sameContent(intent(block), intent(current)));
  const toRevision = spec.specRevision + Number(semantic);
  return {
    spec: { ...spec, blocks, specRevision: toRevision },
    block,
    change: {
      specId: spec.id,
      author,
      fromRevision: spec.specRevision,
      toRevision,
      changedBlockIds: [blockId],
      at,
    },
  };
}
