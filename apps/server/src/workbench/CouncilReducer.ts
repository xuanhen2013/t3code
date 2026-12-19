import type { CouncilSummary, Opinion } from "@t3tools/contracts";

import { clipSpecText } from "@t3tools/shared/workbench";

export interface CouncilParticipant {
  readonly slotId: string;
  readonly attemptId: string;
  readonly result?: { readonly opinionRef: string; readonly opinion: Opinion };
}
const normalized = (text: string) => text.trim().replace(/\s+/g, " ").toLowerCase();

export function reduceCouncil(round: readonly CouncilParticipant[]): CouncilSummary {
  const groups = new Map<
    string,
    {
      option: string;
      reasons: string[];
      objections: string[];
      opinionRefs: string[];
      claims: { opinionRef: string; claimIndex: number }[];
    }
  >();
  const questions = new Set<string>();
  const blindSpots = new Set<string>();
  const objections = new Set<string>();
  const participants = round
    .toSorted((a, b) => a.slotId.localeCompare(b.slotId))
    .map(({ slotId, attemptId, result }) => {
      if (!result) return { slotId, attemptId, status: "missing" as const };
      const { opinionRef, opinion } = result;
      const key = normalized(opinion.option);
      const group = groups.get(key) ?? {
        option: opinion.option.trim(),
        reasons: [],
        objections: [],
        opinionRefs: [],
        claims: [],
      };
      group.opinionRefs.push(opinionRef);
      const reason = clipSpecText(opinion.rationale, 384).trim();
      if (reason && !group.reasons.includes(reason)) group.reasons.push(reason);
      opinion.claims.forEach(({ claim, stance }, claimIndex) => {
        group.claims.push({ opinionRef, claimIndex });
        if (stance === "risk") blindSpots.add(claim);
        if (stance === "oppose") {
          objections.add(opinionRef);
          if (!group.objections.includes(claim)) group.objections.push(claim);
          questions.add(claim);
        }
      });
      groups.set(key, group);
      for (const question of opinion.openQuestions) questions.add(question);
      return { slotId, attemptId, status: "complete" as const, opinionRef };
    });
  const options = [...groups.values()].sort(
    (a, b) => b.opinionRefs.length - a.opinionRefs.length || a.option.localeCompare(b.option),
  );
  const missing = participants.filter((p) => p.status === "missing");
  const max = options[0]?.opinionRefs.length ?? 0;
  const tied = options.filter((group) => group.opinionRefs.length === max).length > 1;
  const unanimous =
    participants.length >= 2 &&
    missing.length === 0 &&
    options.length === 1 &&
    !objections.size &&
    questions.size === 0;
  if (missing.length)
    blindSpots.add("Missing responses: " + missing.map((p) => p.slotId).join(", "));
  if (unanimous && !blindSpots.size)
    blindSpots.add("No dissenting view was recorded. Shared assumptions may be untested.");
  return {
    unanimous,
    participants,
    options,
    blindSpots: [...blindSpots],
    openQuestions: [...questions],
    minorityRefs: options.flatMap((group) =>
      tied || group.opinionRefs.length < max
        ? group.opinionRefs
        : group.opinionRefs.filter((ref) => objections.has(ref)),
    ),
  };
}
