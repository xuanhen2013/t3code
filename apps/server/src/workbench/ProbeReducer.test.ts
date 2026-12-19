import { ProjectId, ThreadId, type EvidenceSource, type Spec } from "@t3tools/contracts";
import { applySpecPatch } from "@t3tools/shared/workbench";
import { describe, expect, it } from "vite-plus/test";

import { reduceProbe, validateSource } from "./ProbeReducer.ts";

const at = "2026-11-01T00:00:00.000Z";
const initial: Spec = {
  id: "spec-a",
  projectId: ProjectId.make("project-a"),
  ownerThreadId: ThreadId.make("thread-a"),
  title: "Feature",
  specRevision: 1,
  blocks: [
    {
      blockId: "goal",
      kind: "goal",
      content: "Original",
      blockVersion: 1,
      lockedByHuman: false,
      order: 0,
      createdAt: at,
      updatedAt: at,
    },
  ],
};

describe("Probe reducer", () => {
  it("retains a human edit while independent results append in completion order without changing the revision", () => {
    const human = applySpecPatch(
      initial,
      { blockId: "goal", expectedBlockVersion: 1, value: { kind: "goal", content: "Human goal" } },
      "human",
      at,
      "unused",
    ).spec;
    const results = [
      { attemptId: "attempt-c", source: { kind: "artifact" as const, artifactId: "file-c" } },
      {
        attemptId: "attempt-a",
        source: { kind: "git" as const, sha: "a".repeat(40), path: "src/a.ts", line: 3 },
      },
      { attemptId: "attempt-b", source: { kind: "web" as const, url: "https://example.test" } },
    ];
    let current = human;
    for (const result of results) {
      current = reduceProbe(
        current,
        { evidence: [{ claim: `Claim ${result.attemptId}`, source: result.source }] },
        result.attemptId,
        at,
      ).spec;
    }
    expect(current.specRevision).toBe(2);
    expect(current.blocks.find((block) => block.blockId === "goal")).toMatchObject({
      content: "Human goal",
      blockVersion: 2,
      lockedByHuman: true,
    });
    expect(
      current.blocks.flatMap((block) =>
        block.kind === "evidence" ? [[block.content.claim, block.content.attemptId]] : [],
      ),
    ).toEqual(results.map(({ attemptId }) => [`Claim ${attemptId}`, attemptId]));

    const duplicate = reduceProbe(
      current,
      {
        evidence: [
          { claim: "Claim attempt-b", source: { kind: "web", url: "https://example.test/" } },
        ],
      },
      "retry",
      at,
    );
    expect(duplicate.spec).toBe(current);
    expect(duplicate.edits).toEqual([]);
  });

  it("rejects evidence that escapes a repository or embeds credentials in a web URL", () => {
    const source = (path: string): EvidenceSource => ({
      kind: "git",
      sha: "a".repeat(40),
      path,
      line: 1,
    });
    for (const invalid of [
      source("../private"),
      source("/etc/passwd"),
      source("src/../private"),
      source("src\\private"),
      { kind: "web" as const, url: "file:///tmp/private" },
      { kind: "web" as const, url: "https://user:secret@example.test/path" },
    ]) {
      expect(() => validateSource(invalid)).toThrow(
        expect.objectContaining({ code: "invalid_request" }),
      );
    }
    expect(validateSource(source("src/index.ts"))).toEqual(source("src/index.ts"));
  });
});
