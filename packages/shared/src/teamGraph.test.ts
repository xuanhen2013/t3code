import { TaskLedger, TeamDag } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { computeAmendmentImpact, computeImpactClosure, validateTeamDag } from "./teamGraph.ts";

const decodeDag = Schema.decodeUnknownSync(TeamDag);
const decodeLedger = Schema.decodeSync(TaskLedger);

function agent(id: string, dependsOn: string[] = [], sourceDependsOn?: string[]) {
  return {
    id,
    kind: "agent",
    title: id,
    capability: "coder",
    task: `Complete ${id}`,
    isolation: "worktree",
    dependsOn,
    ...(sourceDependsOn === undefined ? {} : { sourceDependsOn }),
  } as const;
}

function gate(id: string, dependsOn: string[]) {
  return { id, kind: "gate", title: id, dependsOn } as const;
}

function dag(phases: ReadonlyArray<{ id: string; title: string; nodes: readonly unknown[] }>) {
  return decodeDag({ phases });
}

describe("team DAG", () => {
  it("returns a deterministic topological order and explicit source dependencies", () => {
    const plan = dag([
      { id: "discovery", title: "Discovery", nodes: [agent("research"), agent("design")] },
      {
        id: "build",
        title: "Build",
        nodes: [
          agent("implement", ["research", "design"], ["design"]),
          agent("test", ["implement"], ["implement"]),
        ],
      },
      { id: "verify", title: "Verify", nodes: [gate("checks", ["test"])] },
    ]);
    const first = validateTeamDag(plan);
    const second = validateTeamDag(plan);
    expect(first.order).toEqual(second.order);
    expect(first.sourceDependencies).toEqual(second.sourceDependencies);
    expect(new Set(first.order)).toEqual(
      new Set(["research", "design", "implement", "test", "checks"]),
    );
    for (const [before, after] of [
      ["research", "implement"],
      ["design", "implement"],
      ["implement", "test"],
      ["test", "checks"],
    ] as const) {
      expect(first.order.indexOf(before)).toBeLessThan(first.order.indexOf(after));
    }
    expect(first.sourceDependencies.get("implement")).toEqual(["design"]);
    expect(first.sourceDependencies.get("test")).toEqual(["implement"]);
  });

  it("rejects duplicate IDs, missing references, cycles, and backwards phase dependencies", () => {
    const invalid = [
      dag([{ id: "one", title: "One", nodes: [agent("same"), agent("same")] }]),
      dag([
        { id: "same", title: "One", nodes: [agent("a")] },
        { id: "same", title: "Two", nodes: [agent("b")] },
      ]),
      dag([{ id: "one", title: "One", nodes: [agent("a", ["missing"])] }]),
      dag([{ id: "one", title: "One", nodes: [agent("a", [], ["missing"])] }]),
      dag([{ id: "one", title: "One", nodes: [agent("a", [], ["a"])] }]),
      dag([{ id: "one", title: "One", nodes: [agent("a", ["b"]), agent("b", ["a"])] }]),
      dag([
        { id: "early", title: "Early", nodes: [agent("a", ["b"])] },
        { id: "late", title: "Late", nodes: [agent("b")] },
      ]),
      dag([
        { id: "early", title: "Early", nodes: [agent("a", [], ["b"])] },
        { id: "late", title: "Late", nodes: [agent("b")] },
      ]),
    ];
    for (const plan of invalid) expect(() => validateTeamDag(plan)).toThrow();
  });

  it("orders source-only dependencies and resolves sources through gates", () => {
    const plan = dag([
      { id: "build", title: "Build", nodes: [agent("z"), agent("a")] },
      {
        id: "verify",
        title: "Verify",
        nodes: [gate("check", ["z", "a"]), gate("approve", ["check"])],
      },
      {
        id: "finish",
        title: "Finish",
        nodes: [agent("source-only", [], ["z"]), agent("final", ["approve"], ["approve"])],
      },
    ]);
    const result = validateTeamDag(plan);
    expect(result.dependencies.get("source-only")).toEqual(["z"]);
    expect(result.order.indexOf("z")).toBeLessThan(result.order.indexOf("source-only"));
    expect(result.sourceDependencies.get("source-only")).toEqual(["z"]);
    expect(result.sourceDependencies.get("final")).toEqual(["a", "z"]);
    expect(computeImpactClosure(plan, ["z"])).toEqual([
      "z",
      "check",
      "approve",
      "final",
      "source-only",
    ]);
  });

  it("rejects rework targets that are missing, gates, later agents, or duplicates", () => {
    const makePlan = (targets: string[]) =>
      dag([
        {
          id: "build",
          title: "Build",
          nodes: [
            agent("coder"),
            {
              ...gate("check", ["coder"]),
              onFailure: { rework: targets, maxReworks: 2 },
            },
          ],
        },
        { id: "later", title: "Later", nodes: [agent("next", ["check"])] },
      ]);
    expect(validateTeamDag(makePlan(["coder"])).order).toEqual(["coder", "check", "next"]);
    for (const target of ["missing", "check", "next"]) {
      expect(() => validateTeamDag(makePlan([target]))).toThrow(`Invalid rework target ${target}`);
    }
    expect(() => validateTeamDag(makePlan(["coder", "coder"]))).toThrow("Duplicate reference");
  });

  it("includes changed nodes and their transitive dependents, without unrelated work", () => {
    const plan = dag([
      { id: "start", title: "Start", nodes: [agent("api"), agent("docs")] },
      {
        id: "build",
        title: "Build",
        nodes: [agent("client", ["api"], ["api"]), agent("guide", ["docs"])],
      },
      { id: "verify", title: "Verify", nodes: [gate("test", ["client"])] },
      { id: "release", title: "Release", nodes: [agent("publish", ["test"])] },
    ]);
    expect(new Set(computeImpactClosure(plan, ["api"]))).toEqual(
      new Set(["api", "client", "test", "publish"]),
    );
    const multi = computeImpactClosure(plan, ["docs", "api", "docs"]);
    expect(new Set(multi)).toEqual(new Set(["api", "docs", "client", "guide", "test", "publish"]));
    expect(multi).toEqual(computeImpactClosure(plan, ["docs", "api", "docs"]));
  });

  it("invalidates readers and their dependents when requirements change", () => {
    const plan = dag([
      {
        id: "work",
        title: "Work",
        nodes: [
          { ...agent("platform"), reads: ["constraints.platform"] },
          { ...agent("client", ["platform"]), reads: ["contracts.api"] },
          { ...agent("api"), reads: ["contracts.api"] },
          { ...agent("docs"), reads: ["facts.branch"] },
          gate("checks", ["client"]),
        ],
      },
    ]);
    const before = decodeLedger({
      reqVersion: 1,
      goal: "Ship the app",
      constraints: { platform: "web" },
      contracts: { api: "JSON" },
      facts: { branch: "main" },
      stepArtifacts: {},
      amendments: [],
    });
    const after = { ...before, reqVersion: 2, constraints: { platform: "desktop" } };
    expect(new Set(computeAmendmentImpact(plan, before, after))).toEqual(
      new Set(["platform", "client", "checks"]),
    );
    expect(
      new Set(computeAmendmentImpact(plan, before, { ...before, reqVersion: 2, goal: "New goal" })),
    ).toEqual(new Set(["platform", "client", "checks", "api", "docs"]));
  });
});
