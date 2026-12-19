import { FindingEvidence, WorkbenchRpcError, EvidenceSource, type Spec } from "@t3tools/contracts";
import { applySpecPatch, type SpecEdit } from "@t3tools/shared/workbench";
import * as Schema from "effect/Schema";
import { digestText } from "../team/TeamIdentity.ts";

const sameSource = Schema.toEquivalence(EvidenceSource);
export const ProbeOutput = Schema.Struct({
  evidence: Schema.Array(FindingEvidence).check(Schema.isMinLength(1), Schema.isMaxLength(32)),
});
export type ProbeOutput = typeof ProbeOutput.Type;

export function validateSource(source: EvidenceSource): EvidenceSource {
  if (
    source.kind === "git" &&
    !source.path.startsWith("/") &&
    !/[\\:\0\r\n]/.test(source.path) &&
    source.path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
  )
    return source;
  if (source.kind === "artifact") return source;
  if (source.kind === "web" && URL.canParse(source.url)) {
    const url = new URL(source.url);
    if (["https:", "http:"].includes(url.protocol) && !url.username && !url.password)
      return { kind: "web", url: url.href };
  }
  throw new WorkbenchRpcError({ code: "invalid_request", message: "Invalid evidence source." });
}
export function reduceProbe(spec: Spec, output: ProbeOutput, attemptId: string, at: string) {
  const edits: SpecEdit[] = [];
  let next = spec;
  for (const item of output.evidence) {
    const source = validateSource(item.source);
    const claim = item.claim.trim();
    const blockId = "pin-" + digestText(JSON.stringify([source, claim]));
    if (
      next.blocks.some(
        (block) =>
          block.kind === "evidence" &&
          block.content.claim === claim &&
          sameSource(block.content.source, source),
      )
    )
      continue;
    const edit = applySpecPatch(
      next,
      {
        blockId,
        expectedBlockVersion: 0,
        value: { kind: "evidence", content: { claim, source, attemptId, observedAt: at } },
      },
      "probe",
      at,
      blockId,
    );
    edits.push(edit);
    next = edit.spec;
  }
  return { spec: next, edits };
}
