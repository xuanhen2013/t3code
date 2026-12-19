import { CouncilSummary, type Opinion } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { reduceCouncil, type CouncilParticipant } from "./CouncilReducer.ts";

const decodeSummary = Schema.decodeSync(CouncilSummary);

const participant = (
  slotId: string,
  option: string,
  overrides: Partial<Opinion> = {},
): CouncilParticipant => ({
  slotId,
  attemptId: `attempt-${slotId}`,
  result: {
    opinionRef: `opinion-${slotId}`,
    opinion: { option, rationale: "Reason", claims: [], openQuestions: [], ...overrides },
  },
});

describe("Council reducer", () => {
  it("recognizes complete unanimous agreement while preserving a shared-assumption warning", () => {
    const summary = reduceCouncil([participant("b", " USE CACHE "), participant("a", "use cache")]);
    expect(summary.unanimous).toBe(true);
    expect(summary.participants.map(({ slotId }) => slotId)).toEqual(["a", "b"]);
    expect(summary.options).toMatchObject([{ opinionRefs: ["opinion-a", "opinion-b"] }]);
    expect(summary.minorityRefs).toEqual([]);
    expect(summary.blindSpots).not.toEqual([]);
  });

  it("retains minority opinions, risks and missing participants instead of declaring consensus", () => {
    const summary = reduceCouncil([
      participant("b", "Cache", {
        rationale: "Fast reads",
        claims: [{ claim: "Stale data", stance: "risk" }],
      }),
      participant("a", "Cache", { rationale: "Lower latency" }),
      participant("c", "No cache", {
        rationale: "Simpler correctness",
        claims: [{ claim: "Invalidation is unsafe", stance: "oppose" }],
        openQuestions: ["What is the expiry?"],
      }),
      { slotId: "d", attemptId: "attempt-d" },
    ]);
    expect(summary.unanimous).toBe(false);
    expect(summary.options.map(({ option, opinionRefs }) => [option, opinionRefs])).toEqual([
      ["Cache", ["opinion-a", "opinion-b"]],
      ["No cache", ["opinion-c"]],
    ]);
    expect(summary.minorityRefs).toEqual(["opinion-c"]);
    expect(summary.options.map(({ reasons }) => reasons)).toEqual([
      ["Lower latency", "Fast reads"],
      ["Simpler correctness"],
    ]);
    expect(summary.options[1]?.claims).toEqual([{ opinionRef: "opinion-c", claimIndex: 0 }]);
    expect(summary.options.map(({ objections }) => objections)).toEqual([
      [],
      ["Invalidation is unsafe"],
    ]);
    expect(summary.openQuestions).toEqual(["Invalidation is unsafe", "What is the expiry?"]);
    const legacy = {
      ...summary,
      options: summary.options.map(({ objections: _, ...option }) => option),
    };
    expect(decodeSummary(legacy).options.map(({ objections }) => objections)).toEqual([
      undefined,
      undefined,
    ]);
    expect(summary.blindSpots).toEqual(
      expect.arrayContaining(["Stale data", "Missing responses: d"]),
    );
    expect(summary.participants).toContainEqual({
      slotId: "d",
      attemptId: "attempt-d",
      status: "missing",
    });
  });
});
