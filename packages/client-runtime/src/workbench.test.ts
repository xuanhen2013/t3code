import {
  ProjectId,
  ProviderInstanceId,
  ThreadId,
  type AttemptSummary,
  type WaveSummary,
  type WorkbenchGetResult,
  type WorkbenchIndexEntry,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { foldWorkbenchFrame, foldWorkbenchIndex } from "./workbench.ts";

const threadId = ThreadId.make("thread-a");
const otherThread = ThreadId.make("thread-b");
const at = "2026-11-01T00:00:00.000Z";
const entry: WorkbenchIndexEntry = {
  threadId,
  hasSpec: true,
  activeWaveCount: 1,
  pendingActionCount: 0,
  updatedAt: at,
};
const wave = (id: string): WaveSummary => ({
  id,
  specId: "spec-a",
  parentThreadId: threadId,
  kind: "probe",
  intent: "Investigate",
  status: "running",
  waitReasons: [],
  publishOutcome: "none",
  revision: 1,
  round: 1,
  budget: { maxAttempts: 3, maxRounds: 1, timeoutMs: 1000 },
  createdAt: at,
  updatedAt: at,
  target: { kind: "spec" },
  artifactIds: [],
});
const attempt = (id: string, waveId: string): AttemptSummary => ({
  id,
  waveId,
  slotId: id,
  generation: 1,
  round: 1,
  status: "running",
  readOnly: "no_tools",
});
const state: WorkbenchGetResult = {
  threadId,
  seq: 10,
  spec: {
    id: "spec-a",
    projectId: ProjectId.make("project-a"),
    ownerThreadId: threadId,
    title: "Feature",
    specRevision: 1,
    blocks: [],
  },
  waves: [wave("wave-a"), wave("wave-b")],
  attempts: [attempt("attempt-a", "wave-a"), attempt("attempt-b", "wave-b")],
  proposals: [],
  actions: [],
};

describe("workbench projections", () => {
  it("projects a build gate approval and its resolution without losing other waves", () => {
    const model = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
    const build: WaveSummary = {
      ...wave("wave-build"),
      kind: "build",
      build: {
        slices: [{ id: "api", title: "Implement API", dependsOn: [], model }],
        challenge: { instanceId: ProviderInstanceId.make("claude"), model: "sonnet" },
        candidates: [],
        gate: { command: { executable: "npm", args: ["test"] }, status: "pending" },
        fixRound: 0,
        maxAutoFixRounds: 2,
      },
    };
    const original = { ...state, waves: [...state.waves, build] };
    const pending = {
      actionId: "gate-approval",
      kind: "execute_gate" as const,
      waveId: build.id,
      digest: "a".repeat(64),
    };
    const approval: WaveSummary = {
      ...build,
      revision: 2,
      status: "waiting",
      waitReasons: ["approval"],
      build: {
        ...build.build!,
        gate: { ...build.build!.gate, status: "approval", digest: pending.digest },
      },
    };
    const waiting = foldWorkbenchFrame(
      original,
      { type: "delta", threadId, seq: 11, wave: approval, actions: [pending] },
      threadId,
    );
    expect(waiting?.waves).toEqual([...state.waves, approval]);
    expect(waiting?.actions).toEqual([pending]);
    expect(waiting?.attempts).toEqual(state.attempts);

    const running: WaveSummary = {
      ...approval,
      revision: 3,
      status: "running",
      waitReasons: [],
      build: { ...approval.build!, gate: { ...approval.build!.gate, status: "running" } },
    };
    const resolved = foldWorkbenchFrame(
      waiting,
      { type: "delta", threadId, seq: 12, wave: running, actions: [] },
      threadId,
    );
    expect(resolved?.waves).toEqual([...state.waves, running]);
    expect(resolved?.actions).toEqual([]);
  });

  it("merges out-of-order wave completions while keeping unrelated attempts and rejects a sequence gap", () => {
    const current = foldWorkbenchFrame(null, { type: "snapshot", state }, threadId);
    const next = foldWorkbenchFrame(
      current,
      {
        type: "delta",
        threadId,
        seq: 11,
        wave: { ...wave("wave-b"), status: "succeeded", revision: 2 },
        attempts: [{ ...attempt("attempt-b", "wave-b"), status: "succeeded" }],
      },
      threadId,
    );
    expect(next?.waves).toEqual([
      wave("wave-a"),
      { ...wave("wave-b"), status: "succeeded", revision: 2 },
    ]);
    expect(next?.attempts).toEqual([
      attempt("attempt-a", "wave-a"),
      { ...attempt("attempt-b", "wave-b"), status: "succeeded" },
    ]);
    expect(foldWorkbenchFrame(next, { type: "delta", threadId, seq: 11 }, threadId)).toBe(next);
    expect(
      foldWorkbenchFrame(next, { type: "delta", threadId: otherThread, seq: 12 }, threadId),
    ).toBe(next);
    expect(foldWorkbenchFrame(next, { type: "delta", threadId, seq: 13 }, threadId)).toBeNull();
  });

  it("does not let an older snapshot replace a newer thread projection", () => {
    const current = foldWorkbenchFrame(null, { type: "snapshot", state }, threadId);
    expect(
      foldWorkbenchFrame(
        current,
        { type: "snapshot", state: { ...state, seq: 9, spec: null } },
        threadId,
      ),
    ).toBe(current);
    const redacted = { ...state, spec: null };
    expect(foldWorkbenchFrame(current, { type: "snapshot", state: redacted }, threadId)).toEqual(
      redacted,
    );
  });

  it("does not let an older index snapshot replace a newer index projection", () => {
    const index = foldWorkbenchIndex(null, { type: "index", seq: 10, entries: [entry] });
    expect(foldWorkbenchIndex(index, { type: "index", seq: 9, entries: [] })).toBe(index);
    expect(foldWorkbenchIndex(index, { type: "index_delta", seq: 12, entry })).toBeNull();
  });
});
