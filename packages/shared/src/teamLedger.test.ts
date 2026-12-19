import { TaskLedger } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import {
  checkWorkerOutputVersion,
  diffTaskLedgers,
  renderWorkerPromptSnapshot,
} from "./teamLedger.ts";

const decodeLedger = Schema.decodeUnknownSync(TaskLedger);
const initial = decodeLedger({
  reqVersion: 1,
  goal: "Ship 日本語 support",
  constraints: { platform: "web", security: "authenticated" },
  contracts: { api: "JSON" },
  facts: { branch: "main", obsolete: "remove" },
  stepArtifacts: { design: ["design.md"] },
  amendments: [],
});

describe("team ledger", () => {
  it("renders a compact UTF-8-safe worker snapshot with the current requirements", () => {
    const ledger = {
      ...initial,
      facts: Object.fromEntries(
        Array.from({ length: 60 }, (_, index) => [`fact-${index}`, "漢🙂".repeat(30)]),
      ),
    };
    const snapshot = renderWorkerPromptSnapshot(ledger);
    const bytes = new TextEncoder().encode(snapshot);
    expect(new TextDecoder().decode(bytes)).toBe(snapshot);
    expect(snapshot).toContain("日本語");
    expect(snapshot).toContain("Ship");
    expect(snapshot).toContain("Requirements V1");
    expect(snapshot).toContain("authenticated");
    expect(snapshot).toContain("JSON");
    expect(bytes.byteLength).toBeLessThanOrEqual(3 * 1024);
    expect(renderWorkerPromptSnapshot(ledger)).toBe(snapshot);
  });

  it("diffs added, removed, and changed requirement keys independently of version metadata", () => {
    const after = {
      ...initial,
      reqVersion: 2,
      goal: "Ship French support",
      constraints: { ...initial.constraints, platform: "desktop" },
      facts: { branch: "main", added: "new" },
      stepArtifacts: { design: ["design-v2.md"] },
      amendments: [
        { reqVersion: 2, summary: "Update scope", updatedAt: "2026-12-01T00:00:00.000Z" },
      ],
    };
    expect(new Set(diffTaskLedgers(initial, after).changedKeys)).toEqual(
      new Set([
        "goal",
        "constraints.platform",
        "facts.obsolete",
        "facts.added",
        "stepArtifacts.design",
      ]),
    );
    expect(diffTaskLedgers(initial, { ...initial, reqVersion: 2 }).changedKeys).toEqual([]);
  });

  it("revalidates only when a complete history proves every read is unchanged", () => {
    const ledger = { ...initial, reqVersion: 3 };
    const secondVersion = { reqVersion: 2, changedKeys: ["facts.branch"] };
    const thirdVersion = { reqVersion: 3, changedKeys: ["constraints.platform"] };
    const unrelated = [secondVersion, thirdVersion];
    expect(checkWorkerOutputVersion({ basedOnReqVersion: 3, ledger, changes: [] })).toBe("current");
    expect(
      checkWorkerOutputVersion({
        basedOnReqVersion: 1,
        ledger,
        reads: ["contracts.api"],
        changes: unrelated,
      }),
    ).toBe("revalidated");
    expect(
      checkWorkerOutputVersion({
        basedOnReqVersion: 1,
        ledger,
        reads: ["facts.branch"],
        changes: unrelated,
      }),
    ).toBe("stale");
    expect(
      checkWorkerOutputVersion({
        basedOnReqVersion: 1,
        ledger,
        reads: ["facts.*"],
        changes: unrelated,
      }),
    ).toBe("stale");
    expect(checkWorkerOutputVersion({ basedOnReqVersion: 1, ledger, changes: unrelated })).toBe(
      "stale",
    );
    expect(
      checkWorkerOutputVersion({
        basedOnReqVersion: 1,
        ledger,
        reads: ["contracts.api"],
        changes: [thirdVersion],
      }),
    ).toBe("stale");
    expect(
      checkWorkerOutputVersion({
        basedOnReqVersion: 1,
        ledger,
        reads: ["contracts.api"],
        changes: [{ reqVersion: 2, changedKeys: ["goal"] }, thirdVersion],
      }),
    ).toBe("stale");
    expect(checkWorkerOutputVersion({ basedOnReqVersion: 4, ledger, changes: [] })).toBe("stale");
  });
});
