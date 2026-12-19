import { RegistryContext, useAtomInitialValues } from "@effect/atom-react";
import { secondTick } from "@t3tools/client-runtime/clock";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthFilesystemReadScope,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  WorkbenchRpcError,
  type AuthEnvironmentScope,
  type AuthSessionState,
  type AttemptSummary,
  type CouncilSummary,
  type PendingAction,
  type ReviewDiffPreviewSource,
  type SpecProposal,
  type WorkbenchGetResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { render } from "../../../test/render";
import {
  workbenchArenaAttempts,
  workbenchArenaState,
  workbenchBuildAttempts,
  workbenchBuildState,
  workbenchSnapshot,
  workbenchTime,
  workbenchWave,
} from "../../../test/workbenchFixtures";
import { useDiffPanelStore } from "../../diffPanelStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { environmentSession } from "../../state/session";
import { LivingSpecPanel } from "./LivingSpecPanel";
import { CouncilCard } from "./CouncilCard";
import { DiffAuditButton } from "./DiffAuditButton";
import { ProbeSummaryRow } from "./ProbeSummaryRow";

const threadId = ThreadId.make("workbench-panel-thread");
const api = serverEnvironment.workbench;
const digest = "a".repeat(64);

function fixture(
  name: string,
  snapshot: WorkbenchGetResult,
  canOperate = true,
  scopes?: readonly AuthEnvironmentScope[],
) {
  const environmentId = EnvironmentId.make(`workbench-panel-${name}`);
  const ref = scopeThreadRef(environmentId, threadId);
  const registry = AtomRegistry.make();
  const atom = api.threadAtom(ref);
  const grants = scopes ?? [
    AuthOrchestrationReadScope,
    AuthFilesystemReadScope,
    AuthTerminalReadScope,
    ...(canOperate
      ? [AuthOrchestrationOperateScope, AuthSourceControlWriteScope, AuthTerminalOperateScope]
      : []),
  ];
  const session: AuthSessionState = {
    authenticated: true,
    scopes: grants,
    permissions: grants,
    auth: {
      policy: "remote-reachable",
      bootstrapMethods: ["one-time-token"],
      sessionMethods: ["bearer-access-token"],
      sessionCookieName: "t3_session",
    },
  };
  function Seeded({ children }: { children: ReactNode }) {
    useAtomInitialValues([
      Atom.initialValue(
        environmentSession.sessionStateAtom(environmentId),
        AsyncResult.success(session),
      ),
      Atom.initialValue(atom, snapshot),
      Atom.initialValue(api.availableAtom(environmentId), true),
      Atom.initialValue(api.patchSpec.permissionAtom(environmentId), canOperate),
      Atom.initialValue(api.startWave.permissionAtom(environmentId), canOperate),
      Atom.initialValue(api.control.permissionAtom(environmentId), canOperate),
      Atom.initialValue(api.resolveAction.permissionAtom(environmentId), canOperate),
      Atom.initialValue(api.readArtifact.permissionAtom(environmentId), true),
    ]);
    return children;
  }
  return {
    environmentId,
    ref,
    wrap: (children: ReactNode) => (
      <RegistryContext value={registry}>
        <Seeded>{children}</Seeded>
      </RegistryContext>
    ),
    [Symbol.dispose]: () => registry.dispose(),
  };
}

const proposal: SpecProposal = {
  proposalId: "proposal-1",
  specId: "spec-1",
  blockId: "goal-1",
  expectedBlockVersion: 2,
  proposedContent: { kind: "goal", content: "Protect the release" },
  rationale: "The release needs a guardrail",
  status: "pending",
};
const proposalAction: PendingAction = {
  kind: "accept_spec_patch",
  actionId: "action-1",
  digest,
  proposalId: proposal.proposalId,
  blockId: proposal.blockId,
};

describe("Arena", () => {
  it("approves the selected candidate's gate with its own action and digest", async () => {
    const initial = workbenchArenaState();
    const arena = {
      ...initial,
      participants: initial.participants.map((participant, index) =>
        index === 1
          ? { ...participant, gate: { ...participant.gate, status: "approval" as const } }
          : participant,
      ),
    };
    const wave = workbenchWave(threadId, {
      kind: "arena",
      status: "waiting",
      waitReasons: ["approval"],
      arena,
    });
    const action: PendingAction = {
      actionId: "arena-gate-2",
      kind: "execute_gate",
      waveId: wave.id,
      candidateId: "arena-candidate-2",
      digest: "e".repeat(64),
    };
    const snapshot = workbenchSnapshot(threadId, {
      waves: [wave],
      attempts: workbenchArenaAttempts(),
      actions: [action],
    });
    using test = fixture("arena-gate", snapshot);
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    await screen.getByText("claude-sonnet-4-6").first().click();
    await screen
      .getByRole("button", { name: /approve|run gate|run test/i })
      .first()
      .click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(resolve.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: { threadId, requestId: expect.any(String), ...action, decision: "accept" },
    });

    using restricted = fixture("arena-gate-no-terminal-operation", snapshot, true, [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthFilesystemReadScope,
      AuthTerminalReadScope,
    ]);
    await screen.rerender(
      restricted.wrap(<LivingSpecPanel {...restricted.ref} onClose={() => {}} />),
    );
    await screen.getByText("claude-sonnet-4-6").first().click();
    const approval = screen.getByRole("button", { name: /approve|run gate|run test/i }).first();
    await expect.element(approval).toBeDisabled();
    expect(resolve).toHaveBeenCalledOnce();
  });

  it("publishes the chosen candidate and requests re-selection after publication", async () => {
    const arena = workbenchArenaState();
    const wave = workbenchWave(threadId, {
      kind: "arena",
      status: "waiting",
      waitReasons: ["user_decision"],
      revision: 7,
      arena,
    });
    const actions: PendingAction[] = arena.candidates.map((candidate, index) => ({
      actionId: `choose-arena-${index + 1}`,
      kind: "choose_candidate",
      candidateId: candidate.id,
      waveId: wave.id,
      digest: ["d", "e", "f"][index]!.repeat(64),
    }));
    using test = fixture(
      "arena-choose",
      workbenchSnapshot(threadId, { waves: [wave], attempts: workbenchArenaAttempts(), actions }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    using control = vi
      .spyOn(api.control, "run")
      .mockReturnValue(Effect.succeed({ seq: 3, specRevision: 2 }));
    await screen.getByText("claude-sonnet-4-6").first().click();
    await screen.getByRole("button", { name: "Choose and merge" }).first().click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(resolve.mock.calls[0]?.[1].input).toMatchObject({
      threadId,
      requestId: expect.any(String),
      ...actions[1],
      decision: "accept",
    });

    const published = workbenchWave(threadId, {
      ...wave,
      revision: 8,
      status: "succeeded",
      waitReasons: [],
      publishOutcome: "published",
      arena: { ...arena, winnerId: "arena-candidate-2", publishedId: "arena-candidate-2" },
    });
    using afterPublish = fixture(
      "arena-published",
      workbenchSnapshot(threadId, { waves: [published], attempts: workbenchArenaAttempts() }),
    );
    await screen.rerender(
      afterPublish.wrap(<LivingSpecPanel {...afterPublish.ref} onClose={() => {}} />),
    );
    await screen.getByRole("button", { name: "Choose another candidate" }).click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
    expect(control.mock.calls[0]?.[1].input).toMatchObject({
      threadId,
      waveId: wave.id,
      expectedRevision: 8,
      command: "rechoose",
    });
    using rechoose = fixture(
      "arena-rechoose",
      workbenchSnapshot(threadId, {
        waves: [
          workbenchWave(threadId, {
            ...wave,
            revision: 9,
            arena: { ...arena, publishedId: "arena-candidate-2" },
          }),
        ],
        attempts: workbenchArenaAttempts(),
        actions: [actions[0]!, actions[2]!],
      }),
    );
    await screen.rerender(rechoose.wrap(<LivingSpecPanel {...rechoose.ref} onClose={() => {}} />));
    await screen.getByText("gpt-5.3-codex").first().click();
    await screen.getByRole("button", { name: "Choose and merge" }).first().click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    expect(resolve.mock.calls[1]?.[1].input).toMatchObject({
      threadId,
      requestId: expect.any(String),
      ...actions[2],
      decision: "accept",
    });

    const dirtyArena = { ...arena, frozenInputSha: "f".repeat(40) };
    const dirtyWave = workbenchWave(threadId, { ...wave, arena: dirtyArena });
    using dirty = fixture(
      "arena-choose-dirty",
      workbenchSnapshot(threadId, {
        waves: [dirtyWave],
        attempts: workbenchArenaAttempts(),
        actions,
      }),
    );
    await screen.rerender(dirty.wrap(<LivingSpecPanel {...dirty.ref} onClose={() => {}} />));
    await screen.getByText("claude-sonnet-4-6").first().click();
    await screen.getByRole("button", { name: "Choose and keep patch" }).first().click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(3));
    expect(resolve.mock.calls[2]?.[1].input).toMatchObject({
      threadId,
      ...actions[1],
      decision: "accept",
    });

    using kept = fixture(
      "arena-patch-kept",
      workbenchSnapshot(threadId, {
        waves: [
          workbenchWave(threadId, {
            ...dirtyWave,
            status: "succeeded",
            waitReasons: [],
            publishOutcome: "patch_kept",
            arena: { ...dirtyArena, winnerId: "arena-candidate-2" },
          }),
        ],
        attempts: workbenchArenaAttempts(),
      }),
    );
    await screen.rerender(kept.wrap(<LivingSpecPanel {...kept.ref} onClose={() => {}} />));
    await expect
      .element(screen.getByText("Uncommitted input. Only the candidate patch was kept."))
      .toBeVisible();
    await expect.element(screen.getByText("Merged", { exact: true })).not.toBeInTheDocument();
  });

  it("retains a candidate's publish approval after an RPC failure so it can be retried", async () => {
    const arena = workbenchArenaState({
      winnerId: "arena-candidate-2",
      error: "Could not publish checkout",
    });
    const wave = workbenchWave(threadId, {
      kind: "arena",
      status: "waiting",
      waitReasons: ["approval"],
      arena,
    });
    const action: PendingAction = {
      actionId: "arena-publish-2",
      kind: "publish_checkout",
      waveId: wave.id,
      candidateId: "arena-candidate-2",
      digest: "c".repeat(64),
    };
    using test = fixture(
      "arena-publish-retry",
      workbenchSnapshot(threadId, {
        waves: [wave],
        attempts: workbenchArenaAttempts(),
        actions: [action],
      }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValueOnce(
        Effect.fail(new WorkbenchRpcError({ code: "unavailable", message: "Connection lost" })),
      )
      .mockReturnValue(Effect.succeed({ seq: 3, specRevision: 2 }));
    const retry = screen
      .getByRole("button", { name: /retry.*(publish|merge)|publish|merge/i })
      .first();
    await retry.click();
    await expect.element(screen.getByText(/Connection lost/)).toBeVisible();
    await retry.click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    for (const [, request] of resolve.mock.calls) {
      expect(request.input).toMatchObject({ ...action, threadId, decision: "accept" });
    }
    expect(resolve.mock.calls[0]?.[1].input.requestId).not.toBe(
      resolve.mock.calls[1]?.[1].input.requestId,
    );
  });

  it("reads the selected candidate's gate log without using another candidate's artifact", async () => {
    const arena = workbenchArenaState();
    const wave = workbenchWave(threadId, { kind: "arena", arena });
    using test = fixture(
      "arena-gate-log",
      workbenchSnapshot(threadId, { waves: [wave], attempts: workbenchArenaAttempts() }),
    );
    using read = vi.spyOn(api.readArtifact, "run").mockImplementation((_registry, { input }) =>
      Effect.succeed({
        artifactId: input.artifactId,
        kind: input.kind,
        text: input.artifactId === "arena-gate-2" ? "Candidate 2 passed\n" : "Wrong log\n",
        byteOffset: 0,
        nextByteOffset: input.artifactId === "arena-gate-2" ? 19 : 10,
        totalBytes: input.artifactId === "arena-gate-2" ? 19 : 10,
        eof: true,
      }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    await screen.getByText("claude-sonnet-4-6").first().click();
    await screen.getByRole("tab", { name: /gate.*log|log/i }).click();
    await expect.element(screen.getByText("Candidate 2 passed")).toBeVisible();
    expect(
      read.mock.calls
        .map(([, request]) => request.input)
        .filter((input) => input.kind === "gate_log")
        .map((input) => input.artifactId),
    ).toEqual(["arena-gate-2"]);
  });

  it("switches candidates with 1, 2, and 3 without stealing keys from an input", async () => {
    const wave = workbenchWave(threadId, { kind: "arena", arena: workbenchArenaState() });
    using test = fixture(
      "arena-keyboard",
      workbenchSnapshot(threadId, { waves: [wave], attempts: workbenchArenaAttempts() }),
    );
    await using screen = await render(
      test.wrap(
        <>
          <input aria-label="Notes" />
          <div style={{ width: 960, height: 650 }}>
            <LivingSpecPanel {...test.ref} onClose={() => {}} />
          </div>
        </>,
      ),
    );
    const candidate = (model: string) =>
      screen.getByText(model).first().element().closest<HTMLElement>("button, [role=tab]");
    const selected = (model: string) => {
      const element = candidate(model);
      expect(element).not.toBeNull();
      expect([
        element!.getAttribute("aria-pressed"),
        element!.getAttribute("aria-selected"),
      ]).toContain("true");
    };
    await screen.getByText("gpt-5.4", { exact: true }).first().click();
    await userEvent.keyboard("2");
    await vi.waitFor(() => selected("claude-sonnet-4-6"));
    await userEvent.keyboard("3");
    await vi.waitFor(() => selected("gpt-5.3-codex"));
    const notes = screen.getByRole("textbox", { name: "Notes" });
    await notes.click();
    await userEvent.keyboard("1");
    await expect.element(notes).toHaveValue("1");
    selected("gpt-5.3-codex");
    await screen.getByText("gpt-5.3-codex", { exact: true }).first().click();
    await userEvent.keyboard("1");
    await vi.waitFor(() => selected("gpt-5.4"));
  });

  it("targets retry and cancel at the selected participant", async () => {
    const initial = workbenchArenaState();
    const arena = {
      ...initial,
      candidates: initial.candidates.slice(0, 1),
      participants: initial.participants.map((participant, index) => {
        if (index === 0) return participant;
        const { candidateId: _candidateId, ...unfinished } = participant;
        return { ...unfinished, gate: { ...unfinished.gate, status: "pending" as const } };
      }),
    };
    const attempts = workbenchArenaAttempts().map((attempt, index) => {
      if (index === 0) return attempt;
      const { candidateId: _candidateId, completedAt: _completedAt, ...unfinished } = attempt;
      return index === 1
        ? { ...unfinished, status: "failed" as const, error: "Worker failed" }
        : { ...unfinished, status: "running" as const };
    });
    const wave = workbenchWave(threadId, { kind: "arena", arena, revision: 9 });
    using test = fixture("arena-control", workbenchSnapshot(threadId, { waves: [wave], attempts }));
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using control = vi
      .spyOn(api.control, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    await screen.getByText("claude-sonnet-4-6").first().click();
    await screen.getByRole("button", { name: /retry/i }).first().click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
    expect(control.mock.calls[0]?.[1].input).toMatchObject({
      threadId,
      waveId: wave.id,
      expectedRevision: 9,
      command: "retry",
      slotId: "slot-2",
    });
    await screen.getByText("gpt-5.3-codex").first().click();
    await screen
      .getByRole("button", { name: /cancel/i })
      .first()
      .click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
    expect(control.mock.calls[1]?.[1].input).toMatchObject({
      threadId,
      waveId: wave.id,
      expectedRevision: 9,
      command: "cancel",
      slotId: "slot-3",
    });
  });

  it("opens side-by-side comparison using each candidate's frozen patch and SHAs", async () => {
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    await page.viewport(1400, 900);
    await using _viewport = {
      [Symbol.asyncDispose]: () => page.viewport(viewport.width, viewport.height),
    };
    const arena = workbenchArenaState();
    const wave = workbenchWave(threadId, { kind: "arena", arena });
    using test = fixture(
      "arena-comparison",
      workbenchSnapshot(threadId, { waves: [wave], attempts: workbenchArenaAttempts() }),
    );
    useRightPanelStore.getState().open(test.ref, "spec");
    using _panel = { [Symbol.dispose]: () => useRightPanelStore.getState().removeThread(test.ref) };
    using read = vi.spyOn(api.readArtifact, "run").mockImplementation((_registry, { input }) => {
      const index = Number(input.artifactId.at(-1));
      const text =
        `diff --git a/src/arena-${index}.ts b/src/arena-${index}.ts\n` +
        `--- a/src/arena-${index}.ts\n+++ b/src/arena-${index}.ts\n` +
        `@@ -1 +1 @@\n-old\n+candidate ${index}\n`;
      return Effect.succeed({
        artifactId: input.artifactId,
        kind: input.kind,
        text,
        byteOffset: 0,
        nextByteOffset: text.length,
        totalBytes: text.length,
        eof: true,
      });
    });
    await using screen = await render(
      test.wrap(
        <div style={{ width: 1200, height: 750 }}>
          <LivingSpecPanel {...test.ref} onClose={() => {}} />
        </div>,
      ),
    );
    await vi.waitFor(() =>
      expect(
        read.mock.calls
          .map(([, request]) => request.input)
          .filter((input) => input.kind === "candidate_diff")
          .map((input) => input.artifactId),
      ).toEqual(expect.arrayContaining(["arena-diff-1", "arena-diff-2", "arena-diff-3"])),
    );
    await screen.getByRole("button", { name: "Open comparison" }).click();
    await expect.element(screen.getByText(/aaaaaaaaaa\s*→\s*bbbbbbbbbb/)).toBeVisible();
    await expect.element(screen.getByText(/aaaaaaaaaa\s*→\s*cccccccccc/)).toBeVisible();
    await expect.element(screen.getByText(/aaaaaaaaaa\s*→\s*dddddddddd/)).toBeVisible();
    for (const index of [1, 2, 3]) {
      await expect.element(screen.getByText(`+candidate ${index}`, { exact: true })).toBeVisible();
    }
    const first = screen
      .getByText("gpt-5.4", { exact: true })
      .first()
      .element()
      .getBoundingClientRect();
    const second = screen
      .getByText("claude-sonnet-4-6", { exact: true })
      .first()
      .element()
      .getBoundingClientRect();
    expect(first.right).toBeLessThanOrEqual(second.left);
    expect(first.top).toBeLessThan(second.bottom);
    expect(second.top).toBeLessThan(first.bottom);
    const third = screen
      .getByText("gpt-5.3-codex", { exact: true })
      .first()
      .element()
      .getBoundingClientRect();
    expect(second.right).toBeLessThanOrEqual(third.left);
    expect(second.top).toBeLessThan(third.bottom);
    expect(third.top).toBeLessThan(second.bottom);
  });
});

describe("Living Spec", () => {
  it("approves the displayed build gate using its bound action and digest", async () => {
    const { audit: _audit, ...build } = workbenchBuildState();
    const attempts = workbenchBuildAttempts().filter((attempt) => attempt.stage !== "audit");
    const wave = workbenchWave(threadId, {
      kind: "build",
      status: "waiting",
      waitReasons: ["approval"],
      build,
    });
    const action: PendingAction = {
      actionId: "gate-approval-1",
      kind: "execute_gate",
      waveId: wave.id,
      digest: "d".repeat(64),
    };
    using test = fixture(
      "build-gate-approval",
      workbenchSnapshot(threadId, { waves: [wave], attempts, actions: [action] }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    await expect.element(screen.getByText(/npm test/).first()).toBeVisible();
    await screen.getByRole("button", { name: /approve|run gate|run test/i }).click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(resolve.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: { threadId, requestId: expect.any(String), ...action, decision: "accept" },
    });
    using restricted = fixture(
      "build-gate-read-only",
      workbenchSnapshot(threadId, { waves: [wave], attempts, actions: [action] }),
      false,
    );
    await screen.rerender(
      restricted.wrap(<LivingSpecPanel {...restricted.ref} onClose={() => {}} />),
    );
    const approval = screen.getByRole("button", { name: /approve|run gate|run test/i });
    if (approval.query()) await expect.element(approval).toBeDisabled();
    using noTerminalOperate = fixture(
      "build-gate-no-terminal-operation",
      workbenchSnapshot(threadId, { waves: [wave], attempts, actions: [action] }),
      true,
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthTerminalReadScope],
    );
    await screen.rerender(
      noTerminalOperate.wrap(<LivingSpecPanel {...noTerminalOperate.ref} onClose={() => {}} />),
    );
    if (approval.query()) await expect.element(approval).toBeDisabled();
  });

  it("offers conflict repair and resolution checking against the current build revision", async () => {
    const {
      audit: _audit,
      candidateId: _candidateId,
      ...build
    } = workbenchBuildState({
      candidates: [],
      gate: { command: { executable: "npm", args: ["test"] }, status: "pending" },
      conflict: { worktreePath: "/project/conflict", files: ["src/auth.ts"] },
    });
    const attempts = workbenchBuildAttempts()
      .filter((attempt) => attempt.stage !== "audit")
      .map((attempt) =>
        attempt.stage === "compose"
          ? { ...attempt, status: "failed" as const, error: "Merge conflict" }
          : attempt,
      );
    const wave = workbenchWave(threadId, {
      kind: "build",
      status: "waiting",
      revision: 5,
      waitReasons: ["merge_conflict"],
      build,
    });
    using test = fixture(
      "build-conflict",
      workbenchSnapshot(threadId, { waves: [wave], attempts }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using control = vi
      .spyOn(api.control, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    await expect.element(screen.getByText(/src\/auth\.ts/)).toBeVisible();
    await screen
      .getByRole("button", { name: /auto.*(fix|resolv)|(?:fix|resolv).*auto|fix conflict/i })
      .click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
    expect(control.mock.calls[0]?.[1].input).toMatchObject({
      threadId,
      waveId: wave.id,
      expectedRevision: 5,
      command: "resolve_conflict",
    });
    await screen.getByRole("button", { name: /check.*(resolv|resolution)/i }).click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
    expect(control.mock.calls[1]?.[1].input).toMatchObject({
      threadId,
      waveId: wave.id,
      expectedRevision: 5,
      command: "check_resolution",
    });
  });

  it("retains the publish approval after an RPC failure, allowing a retry", async () => {
    const state = workbenchBuildState();
    const wave = workbenchWave(threadId, {
      kind: "build",
      status: "waiting",
      waitReasons: ["approval"],
      build: {
        ...state,
        gate: { ...state.gate, status: "passed" },
        audit: { ...state.audit!, blocking: 0 },
      },
    });
    const action: PendingAction = {
      actionId: "publish-approval-1",
      kind: "publish_checkout",
      waveId: wave.id,
      digest: "d".repeat(64),
    };
    using test = fixture(
      "build-publish-retry",
      workbenchSnapshot(threadId, {
        waves: [wave],
        attempts: workbenchBuildAttempts(),
        actions: [action],
      }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValueOnce(
        Effect.fail(new WorkbenchRpcError({ code: "unavailable", message: "Connection lost" })),
      )
      .mockReturnValue(Effect.succeed({ seq: 3, specRevision: 2 }));
    const merge = screen.getByRole("button", { name: /merge|publish/i }).first();
    await merge.click();
    await expect.element(screen.getByText(/Connection lost/)).toBeVisible();
    await merge.click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledTimes(2));
    for (const [, request] of resolve.mock.calls) {
      expect(request.input).toMatchObject({ ...action, threadId, decision: "accept" });
    }
    expect(resolve.mock.calls[0]?.[1].input.requestId).not.toBe(
      resolve.mock.calls[1]?.[1].input.requestId,
    );
    using noSourceControlWrite = fixture(
      "build-publish-no-write",
      workbenchSnapshot(threadId, {
        waves: [wave],
        attempts: workbenchBuildAttempts(),
        actions: [action],
      }),
      true,
      [AuthOrchestrationReadScope, AuthOrchestrationOperateScope, AuthTerminalOperateScope],
    );
    await screen.rerender(
      noSourceControlWrite.wrap(
        <LivingSpecPanel {...noSourceControlWrite.ref} onClose={() => {}} />,
      ),
    );
    const restrictedMerge = screen.getByRole("button", { name: /merge|publish/i }).first();
    if (restrictedMerge.query()) await expect.element(restrictedMerge).toBeDisabled();
  });

  it("requests a fresh merge approval after keeping a patch for a dirty workspace", async () => {
    const state = workbenchBuildState();
    const wave = workbenchWave(threadId, {
      kind: "build",
      status: "waiting",
      revision: 4,
      waitReasons: ["parent_changed"],
      publishOutcome: "patch_kept",
      build: {
        ...state,
        gate: { ...state.gate, status: "passed", exitCode: 0 },
        audit: { ...state.audit!, blocking: 0 },
      },
    });
    const attempts = workbenchBuildAttempts();
    using test = fixture(
      "build-patch-kept",
      workbenchSnapshot(threadId, { waves: [wave], attempts }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using control = vi
      .spyOn(api.control, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValue(Effect.succeed({ seq: 3, specRevision: 2 }));
    await expect.element(screen.getByText(/patch.*kept|kept.*patch/i).first()).toBeVisible();
    await screen.getByRole("button", { name: /retry.*merge|retry.*publish|^retry$/i }).click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
    expect(control.mock.calls[0]?.[1].input).toMatchObject({
      threadId,
      waveId: wave.id,
      expectedRevision: 4,
      command: "retry",
    });
    expect(resolve).not.toHaveBeenCalled();

    const action: PendingAction = {
      actionId: "new-publish-approval",
      kind: "publish_checkout",
      waveId: wave.id,
      digest: "f".repeat(64),
    };
    using approval = fixture(
      "build-patch-kept-reapproval",
      workbenchSnapshot(threadId, {
        waves: [{ ...wave, revision: 5, waitReasons: ["approval"] }],
        attempts,
        actions: [action],
      }),
    );
    await screen.rerender(approval.wrap(<LivingSpecPanel {...approval.ref} onClose={() => {}} />));
    await screen
      .getByRole("button", { name: /merge|publish/i })
      .first()
      .click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(resolve.mock.calls[0]?.[1].input).toMatchObject({
      ...action,
      threadId,
      decision: "accept",
    });
  });

  it("inspects a slice's frozen diff, independent audit finding, and paged gate log", async () => {
    const state = workbenchBuildState();
    const sliceCandidate = {
      ...state.candidates[0]!,
      id: "candidate-api",
      attemptId: "attempt-slice-api",
      patchArtifactId: "slice-api-diff",
    };
    const wave = workbenchWave(threadId, {
      kind: "build",
      status: "waiting",
      waitReasons: ["budget_exhausted"],
      build: {
        ...state,
        candidates: [...state.candidates, sliceCandidate],
        gate: { ...state.gate, status: "passed", exitCode: 0 },
        maxAutoFixRounds: 1,
      },
    });
    const attempts = workbenchBuildAttempts().map((attempt) =>
      attempt.slotId === "slice-api" ? { ...attempt, candidateId: sliceCandidate.id } : attempt,
    );
    const snapshot = workbenchSnapshot(threadId, { waves: [wave], attempts });
    using test = fixture("slice-inspector", snapshot);
    const finding = {
      severity: "p1",
      file: "src/auth.ts",
      line: 42,
      title: "Missing session check",
      evidence: "The endpoint accepts an absent session.",
      suggestion: "Require a valid session.",
      fingerprint: "auth-session-1",
    };
    const artifact = {
      audit: JSON.stringify({ findings: [finding] }),
      candidate_diff:
        "diff --git a/src/auth.ts b/src/auth.ts\n--- a/src/auth.ts\n+++ b/src/auth.ts\n@@ -1 +1 @@\n-old\n+new\n",
      gate_log: "Tests passed\n",
    };
    using read = vi.spyOn(api.readArtifact, "run").mockImplementation((_registry, { input }) => {
      const text = artifact[input.kind as keyof typeof artifact] ?? "";
      const offset = input.byteOffset ?? 0;
      const end = input.kind === "gate_log" && offset === 0 ? 6 : text.length;
      return Effect.succeed({
        artifactId: input.artifactId,
        kind: input.kind,
        text: text.slice(offset, end),
        byteOffset: offset,
        nextByteOffset: end,
        totalBytes: text.length,
        eof: end === text.length,
      });
    });
    await using screen = await render(
      test.wrap(
        <div style={{ width: 960, height: 650 }}>
          <LivingSpecPanel {...test.ref} onClose={() => {}} />
        </div>,
      ),
    );
    await expect.element(screen.getByText(/CLI gate/i).first()).toBeVisible();
    await expect.element(screen.getByText(/(?:rework|fix).*1\s*\/\s*1/i).first()).toBeVisible();
    await screen
      .getByRole("button", { name: /Implement API/i })
      .first()
      .click();
    const details = screen.getByRole("complementary", { name: /(?:slice|node) details/i });
    await expect.element(details).toBeVisible();
    await details.getByRole("tab", { name: /diff|changes/i }).click();
    await expect.element(details.getByText(/src\/auth\.ts/).first()).toBeVisible();
    await vi.waitFor(() =>
      expect(read.mock.calls.some(([, request]) => request.input.kind === "candidate_diff")).toBe(
        true,
      ),
    );

    await details.getByRole("tab", { name: /audit/i }).click();
    await expect.element(details.getByText("Missing session check")).toBeVisible();
    await expect.element(details.getByText(/claude-sonnet-4-6/)).toBeVisible();
    await details.getByRole("tab", { name: /gate.*log|log/i }).click();
    await expect.element(details.getByText(/Tests passed/)).toBeVisible();
    expect(
      read.mock.calls
        .map(([, request]) => request.input)
        .filter((input) => input.kind === "gate_log")
        .map((input) => input.byteOffset),
    ).toEqual([0, 6]);
    await details.getByRole("button", { name: /open child thread/i }).click();
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, test.ref),
    ).toMatchObject({
      isOpen: true,
      activeSurfaceId: "thread:thread-slice-api",
      surfaces: expect.arrayContaining([
        expect.objectContaining({ kind: "thread", threadId: ThreadId.make("thread-slice-api") }),
      ]),
    });
    using noTerminalRead = fixture("slice-no-terminal-read", snapshot, true, [
      AuthOrchestrationReadScope,
      AuthOrchestrationOperateScope,
      AuthFilesystemReadScope,
    ]);
    await screen.rerender(
      noTerminalRead.wrap(
        <div style={{ width: 960, height: 650 }}>
          <LivingSpecPanel {...noTerminalRead.ref} onClose={() => {}} />
        </div>,
      ),
    );
    await screen
      .getByRole("button", { name: /Implement API/i })
      .first()
      .click();
    const restricted = screen.getByRole("complementary", { name: /(?:slice|node) details/i });
    await restricted.getByRole("tab", { name: /gate.*log|log/i }).click();
    await expect.element(restricted.getByText(/terminal permission required/i)).toBeVisible();
    expect(read.mock.calls.filter(([, request]) => request.input.kind === "gate_log")).toHaveLength(
      2,
    );
  });

  it("opens audit and gate shortcuts and reads a previous gate log through EOF", async () => {
    const state = workbenchBuildState();
    const wave = workbenchWave(threadId, {
      kind: "build",
      build: {
        ...state,
        gate: { ...state.gate, status: "running", artifactId: "gate-current", outputBytes: 4 },
      },
    });
    const older: AttemptSummary = {
      ...workbenchBuildAttempts()[2]!,
      id: "gate-old",
      slotId: "@gate",
      stage: "gate",
      status: "failed",
      generation: 1,
      resultRef: "gate-old-log",
      completedAt: "2026-11-01T00:00:10.000Z",
    };
    const { completedAt: _completedAt, resultRef: _resultRef, ...running } = older;
    const latest: AttemptSummary = {
      ...running,
      id: "gate-new",
      status: "running",
      generation: 2,
      startedAt: "2026-11-01T00:00:20.000Z",
    };
    using test = fixture(
      "gate-history",
      workbenchSnapshot(threadId, {
        waves: [wave],
        attempts: [...workbenchBuildAttempts(), older, latest],
      }),
    );
    const prefix = "历史检查\n";
    const suffix = "Failed in auth\n";
    const prefixBytes = new TextEncoder().encode(prefix).length;
    const totalBytes = new TextEncoder().encode(prefix + suffix).length;
    using read = vi.spyOn(api.readArtifact, "run").mockImplementation((_registry, { input }) => {
      const offset = input.byteOffset ?? 0;
      const historical = input.artifactId === "gate-old-log";
      const text =
        input.kind === "audit"
          ? JSON.stringify({
              findings: [
                {
                  severity: "p1",
                  file: "src/auth.ts",
                  line: 42,
                  title: "Missing session check",
                  evidence: "The endpoint accepts an absent session.",
                  suggestion: "Require a valid session.",
                  fingerprint: "auth-session-1",
                },
              ],
            })
          : historical
            ? offset === 0
              ? prefix
              : suffix
            : "new\n";
      const nextByteOffset = offset + new TextEncoder().encode(text).length;
      return Effect.succeed({
        artifactId: input.artifactId,
        kind: input.kind,
        text,
        byteOffset: offset,
        nextByteOffset,
        totalBytes: historical ? totalBytes : nextByteOffset,
        eof: !historical || offset !== 0,
      });
    });
    using _clock = vi
      .spyOn(secondTick, "getSnapshot")
      .mockReturnValue(Date.parse("2026-12-01T00:00:00.000Z"));
    await using screen = await render(
      test.wrap(
        <div style={{ width: 960, height: 900 }}>
          <LivingSpecPanel {...test.ref} onClose={() => {}} />
        </div>,
      ),
    );

    await screen.getByRole("button", { name: /unresolved P0\/P1/i }).click();
    const details = screen.getByRole("complementary", { name: /slice details/i });
    await expect
      .element(details.getByRole("tab", { name: "Audit" }))
      .toHaveAttribute("aria-selected", "true");
    await expect.element(details.getByText("Missing session check")).toBeVisible();
    await screen.getByRole("button", { name: "Gate log", exact: true }).click();
    await expect
      .element(details.getByRole("tab", { name: "Gate log" }))
      .toHaveAttribute("aria-selected", "true");
    await expect.element(details.getByText("new")).toBeVisible();

    await screen.getByRole("tab", { name: "Timeline" }).click();
    const oldAttempt = screen.getByRole("button", { name: /CLI gate.*Attempt 1.*Failed/i });
    const newAttempt = screen.getByRole("button", { name: /CLI gate.*Attempt 2.*Running/i });
    await oldAttempt.click();
    await expect.element(oldAttempt).toHaveAttribute("aria-pressed", "true");
    await expect
      .element(details.getByRole("tab", { name: "Gate log" }))
      .toHaveAttribute("aria-selected", "true");
    await expect.element(details.getByText(/历史检查/)).toBeVisible();
    await expect.element(details.getByText(/Failed in auth/)).toBeVisible();
    expect(
      read.mock.calls
        .map(([, request]) => request.input)
        .filter((input) => input.artifactId === "gate-old-log")
        .map((input) => input.byteOffset),
    ).toEqual([0, prefixBytes]);
    await newAttempt.click();
    await expect.element(newAttempt).toHaveAttribute("aria-pressed", "true");
    await expect.element(details.getByText("new")).toBeVisible();
  });

  it("opens a running slice on its live uncommitted worktree changes", async () => {
    const {
      audit: _audit,
      candidateId: _candidateId,
      ...build
    } = workbenchBuildState({
      candidates: [],
      gate: { command: { executable: "npm", args: ["test"] }, status: "pending" },
    });
    const { completedAt: _completedAt, ...pending } = workbenchBuildAttempts()[0]!;
    const attempt = { ...pending, status: "running" as const };
    const wave = workbenchWave(threadId, { kind: "build", build });
    using test = fixture(
      "live-slice-diff",
      workbenchSnapshot(threadId, { waves: [wave], attempts: [attempt] }),
    );
    const worker = scopeThreadRef(test.environmentId, attempt.childThreadId!);
    useDiffPanelStore.getState().selectGitScope(worker, "branch");
    using _selection = {
      [Symbol.dispose]: () => useDiffPanelStore.getState().removeThread(worker),
    };
    await using screen = await render(
      test.wrap(
        <div style={{ width: 960, height: 650 }}>
          <LivingSpecPanel {...test.ref} onClose={() => {}} />
        </div>,
      ),
    );
    await screen
      .getByRole("button", { name: /Implement API/i })
      .first()
      .click();
    const details = screen.getByRole("complementary", { name: /slice details/i });
    await expect
      .element(details.getByRole("button", { name: /Diff scope: Uncommitted/i }))
      .toBeVisible();
  });

  it("navigates dependencies and a previous slice attempt from the Build lenses", async () => {
    const wave = workbenchWave(threadId, { kind: "build", build: workbenchBuildState() });
    const attempts = workbenchBuildAttempts().map((attempt) =>
      attempt.slotId === "slice-api"
        ? { ...attempt, generation: 2, startedAt: "2026-11-01T00:00:20.000Z" }
        : attempt,
    );
    const earlier = {
      ...attempts.find((attempt) => attempt.slotId === "slice-api")!,
      id: "attempt-slice-api-old",
      generation: 1,
      status: "failed" as const,
      error: "Earlier build needs a migration",
      startedAt: workbenchTime,
      completedAt: "2026-11-01T00:00:10.000Z",
    };
    using test = fixture(
      "build-lenses",
      workbenchSnapshot(threadId, { waves: [wave], attempts: [earlier, ...attempts] }),
    );
    await using screen = await render(
      test.wrap(
        <div style={{ width: 960, height: 900 }}>
          <LivingSpecPanel {...test.ref} onClose={() => {}} />
        </div>,
      ),
    );
    await screen.getByRole("tab", { name: /graph|dependencies/i }).click();
    await expect.element(screen.getByText("Implement API").first()).toBeVisible();
    await expect.element(screen.getByText("Build interface").first()).toBeVisible();
    await screen
      .getByRole("button", { name: /Implement API/i })
      .first()
      .click();
    const details = screen.getByRole("complementary", { name: /(?:slice|node) details/i });
    await expect.element(details).toBeVisible();
    await screen.getByRole("tab", { name: /timeline/i }).click();
    await screen.getByRole("button", { name: /Implement API.*Attempt 1.*Failed/i }).click();
    await expect.element(details.getByText("Earlier build needs a migration")).toBeVisible();
  });

  it.each([
    ["Living Spec", "活规格"],
    ["Release checklist", "Release checklist"],
  ])("localizes only the default title in Chinese for %s", async (title, label) => {
    const base = workbenchSnapshot(threadId);
    using test = fixture("title", { ...base, spec: { ...base.spec!, title } });
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
      { locale: "zh" },
    );
    await expect.element(screen.getByRole("button", { name: label, exact: true })).toBeVisible();
  });

  it("saves a versioned inline edit and explicitly locks a block", async () => {
    const snapshot = workbenchSnapshot(threadId);
    using test = fixture("edit", snapshot);
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using patch = vi
      .spyOn(api.patchSpec, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 3 }));

    await screen.getByRole("button", { name: "Ship the feature safely" }).click();
    const goal = screen.getByRole("textbox", { name: "Goal" });
    await expect.element(goal).toHaveFocus();
    await goal.fill("Ship with a rollback plan");
    await screen.getByRole("button", { name: "Save" }).click();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledOnce());
    expect(patch.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: {
        threadId,
        requestId: expect.any(String),
        patch: {
          blockId: "goal-1",
          expectedBlockVersion: 2,
          value: { kind: "goal", content: "Ship with a rollback plan" },
        },
      },
    });
    await screen.getByRole("button", { name: "Lock", exact: true }).click();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1]?.[1].input.patch).toEqual({
      blockId: "goal-1",
      expectedBlockVersion: 2,
      lockedByHuman: true,
    });
  });

  it.each(["accept", "reject"] as const)(
    "%ss a proposed patch using the exact pending action",
    async (decision) => {
      const snapshot = workbenchSnapshot(threadId, {
        proposals: [proposal],
        actions: [proposalAction],
      });
      using test = fixture(`proposal-${decision}`, snapshot);
      await using screen = await render(
        test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
      );
      using resolve = vi
        .spyOn(api.resolveAction, "run")
        .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 3 }));
      await expect.element(screen.getByText("Protect the release")).toBeVisible();
      await screen
        .getByRole("button", { name: decision === "accept" ? "Accept" : "Reject" })
        .click();
      await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
      expect(resolve.mock.calls[0]?.[1]).toMatchObject({
        environmentId: test.environmentId,
        input: { threadId, requestId: expect.any(String), ...proposalAction, decision },
      });
    },
  );

  it("preserves a conflicted draft and retries against the latest block version", async () => {
    const snapshot = workbenchSnapshot(threadId);
    const block = snapshot.spec!.blocks[0]!;
    const latest = { ...block, blockVersion: 3, content: "A newer goal" } as typeof block;
    using test = fixture("conflict", snapshot);
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    using patch = vi
      .spyOn(api.patchSpec, "run")
      .mockReturnValueOnce(
        Effect.fail(
          new WorkbenchRpcError({
            code: "revision_conflict",
            message: "Block changed",
            currentRevision: 3,
            conflict: {
              base: block,
              current: latest,
              proposed: {
                blockId: "goal-1",
                expectedBlockVersion: 2,
                value: { kind: "goal", content: "My goal" },
              },
            },
          }),
        ),
      )
      .mockReturnValue(Effect.succeed({ seq: 3, specRevision: 4 }));
    await screen.getByRole("button", { name: "Ship the feature safely" }).click();
    const goal = screen.getByRole("textbox", { name: "Goal" });
    await goal.fill("My goal");
    await screen.getByRole("button", { name: "Save" }).click();
    await expect.element(screen.getByText(/Latest · A newer goal/)).toBeVisible();
    await expect.element(screen.getByText(/Your draft · My goal/)).toBeVisible();
    await expect.element(goal).toHaveValue("My goal");
    await screen.getByRole("button", { name: "Keep my draft" }).click();
    await vi.waitFor(() => expect(patch).toHaveBeenCalledTimes(2));
    expect(patch.mock.calls[1]?.[1].input.patch).toMatchObject({
      blockId: "goal-1",
      expectedBlockVersion: 3,
      value: { kind: "goal", content: "My goal" },
    });
  });

  it("does not offer proposal decisions without permission", async () => {
    using test = fixture(
      "read-only",
      workbenchSnapshot(threadId, { proposals: [proposal], actions: [proposalAction] }),
      false,
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    await expect.element(screen.getByText("Protect the release")).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Accept" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Reject" })).not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Lock" })).toBeDisabled();
  });

  it("opens an evidence file at its cited line in the same thread", async () => {
    const snapshot = workbenchSnapshot(threadId);
    using test = fixture(
      "evidence",
      workbenchSnapshot(threadId, {
        spec: {
          ...snapshot.spec!,
          blocks: [
            ...snapshot.spec!.blocks,
            {
              kind: "evidence",
              blockId: "evidence-1",
              blockVersion: 1,
              lockedByHuman: false,
              order: 1,
              createdAt: workbenchTime,
              updatedAt: workbenchTime,
              content: {
                claim: "The implementation handles retries here",
                source: { kind: "git", path: "src/worker.ts", line: 42, sha: "b".repeat(40) },
                attemptId: "attempt-1",
                observedAt: workbenchTime,
              },
            },
          ],
        },
      }),
    );
    await using screen = await render(
      test.wrap(<LivingSpecPanel {...test.ref} onClose={() => {}} />),
    );
    await screen.getByRole("button", { name: "worker.ts:42" }).click();
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, test.ref),
    ).toMatchObject({
      activeSurfaceId: "file:src/worker.ts",
      surfaces: [{ kind: "file", relativePath: "src/worker.ts", revealLine: 42 }],
    });
    await screen.getByRole("button", { name: "Evidence pins" }).click();
    await expect.element(screen.getByText("The implementation handles retries here")).toBeVisible();
  });
});

const attempts: AttemptSummary[] = [
  {
    id: "attempt-a",
    waveId: "wave-1",
    slotId: "execute",
    generation: 1,
    round: 1,
    model: { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" },
    status: "succeeded",
    resultRef: "opinion-a",
    readOnly: "codex_sandbox",
  },
  {
    id: "attempt-b",
    waveId: "wave-1",
    slotId: "challenge",
    generation: 1,
    round: 1,
    model: { instanceId: ProviderInstanceId.make("claude"), model: "claude-sonnet-4-6" },
    status: "succeeded",
    resultRef: "opinion-b",
    readOnly: "no_tools",
  },
];
const summary: CouncilSummary = {
  unanimous: false,
  blindSpots: ["No rollback plan"],
  openQuestions: ["Who owns the migration?"],
  minorityRefs: ["opinion-b"],
  options: [
    { option: "Small rollout", reasons: ["Limits impact"], opinionRefs: ["opinion-a"], claims: [] },
    { option: "One release", reasons: ["Faster delivery"], opinionRefs: ["opinion-b"], claims: [] },
  ],
  participants: [
    { slotId: "execute", attemptId: "attempt-a", status: "complete", opinionRef: "opinion-a" },
    { slotId: "challenge", attemptId: "attempt-b", status: "complete", opinionRef: "opinion-b" },
  ],
};
const councilAction: PendingAction = {
  actionId: "decision-1",
  kind: "resolve_decision",
  waveId: "wave-1",
  digest,
};

describe("Council and Probe", () => {
  it.each(["council", "probe"] as const)(
    "cancels a running %s and retries only failed slots within budget",
    async (kind) => {
      const wave = workbenchWave(threadId, { kind, revision: 3 });
      const failed = workbenchWave(threadId, { kind, status: "failed", revision: 4 });
      const current = [{ ...attempts[0]!, status: "stale" as const }, attempts[1]!];
      using test = fixture("controls-" + kind, workbenchSnapshot(threadId, { attempts: current }));
      const Row = kind === "council" ? CouncilCard : ProbeSummaryRow;
      await using screen = await render(
        test.wrap(<Row environmentId={test.environmentId} wave={wave} />),
      );
      using control = vi
        .spyOn(api.control, "run")
        .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 1 }));
      await screen.getByRole("button", { name: "Cancel" }).click();
      await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
      expect(control.mock.calls[0]?.[1].input).toMatchObject({
        threadId,
        waveId: wave.id,
        expectedRevision: 3,
        command: "cancel",
      });
      await screen.rerender(test.wrap(<Row environmentId={test.environmentId} wave={failed} />));
      await screen.getByRole("button", { name: "Retry" }).click();
      await vi.waitFor(() => expect(control).toHaveBeenCalledTimes(2));
      expect(control.mock.calls[1]?.[1].input).toMatchObject({
        threadId,
        waveId: wave.id,
        expectedRevision: 4,
        command: "retry",
      });
      const exhausted = { ...failed, budget: { ...failed.budget, maxAttempts: current.length } };
      await screen.rerender(test.wrap(<Row environmentId={test.environmentId} wave={exhausted} />));
      await expect.element(screen.getByRole("button", { name: "Retry" })).not.toBeInTheDocument();
    },
  );

  it("dismisses a partial diff audit with its bound decision and reports each warning once", async () => {
    const wave = workbenchWave(threadId, {
      target: { kind: "diff" },
      status: "waiting",
      waitReasons: ["user_decision"],
      diversityUnverified: true,
      summary: {
        ...summary,
        options: [summary.options[0]!],
        participants: [
          summary.participants[0]!,
          { slotId: "challenge", attemptId: "attempt-b", status: "missing" },
        ],
      },
    });
    using test = fixture(
      "dismiss",
      workbenchSnapshot(threadId, {
        waves: [wave],
        actions: [councilAction],
        attempts: [attempts[0]!, { ...attempts[1]!, status: "failed" }],
      }),
    );
    await using screen = await render(
      test.wrap(<CouncilCard environmentId={test.environmentId} wave={wave} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    await expect.element(screen.getByText(/Missing responses/)).toBeVisible();
    await expect.element(screen.getByText(/Could not verify that the models/)).toBeVisible();
    await expect.element(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    await screen.getByRole("button", { name: /Dismiss without updating Spec/ }).click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(resolve.mock.calls[0]?.[1].input).toEqual({
      threadId,
      requestId: expect.any(String),
      ...councilAction,
      decision: "reject",
    });
  });

  it("locks the chosen Council option using its pending action digest", async () => {
    const wave = workbenchWave(threadId, {
      status: "waiting",
      waitReasons: ["user_decision"],
      summary,
      budget: { maxAttempts: 4, maxRounds: 2, timeoutMs: 60_000 },
    });
    using test = fixture(
      "decision",
      workbenchSnapshot(threadId, { waves: [wave], attempts, actions: [councilAction] }),
    );
    await using screen = await render(
      test.wrap(<CouncilCard environmentId={test.environmentId} wave={wave} />),
    );
    using resolve = vi
      .spyOn(api.resolveAction, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 3 }));
    await expect.element(screen.getByText("No rollback plan")).toBeVisible();
    await expect.element(screen.getByText("Dissenting view")).toBeVisible();
    await screen.getByRole("button", { name: "Lock decision in Spec" }).nth(1).click();
    await vi.waitFor(() => expect(resolve).toHaveBeenCalledOnce());
    expect(resolve.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: {
        threadId,
        requestId: expect.any(String),
        ...councilAction,
        decision: "accept",
        option: "One release",
      },
    });
  });

  it("loads raw opinions on request, caches them, and requests another round", async () => {
    const wave = workbenchWave(threadId, {
      status: "waiting",
      waitReasons: ["user_decision"],
      summary,
      budget: { maxAttempts: 4, maxRounds: 2, timeoutMs: 60_000 },
      revision: 4,
    });
    using test = fixture(
      "opinions",
      workbenchSnapshot(threadId, { waves: [wave], attempts, actions: [councilAction] }),
    );
    await using screen = await render(
      test.wrap(<CouncilCard environmentId={test.environmentId} wave={wave} />),
    );
    using read = vi.spyOn(api.readArtifact, "run").mockImplementation((_registry, { input }) => {
      const complete = `Full critique for ${input.artifactId}`;
      const offset = input.byteOffset ?? 0;
      const end = input.artifactId === "opinion-a" && offset === 0 ? 10 : complete.length;
      return Effect.succeed({
        artifactId: input.artifactId,
        kind: "opinion",
        text: complete.slice(offset, end),
        byteOffset: offset,
        nextByteOffset: end,
        totalBytes: complete.length,
        eof: end === complete.length,
      });
    });
    using control = vi
      .spyOn(api.control, "run")
      .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
    expect(read).not.toHaveBeenCalled();
    await screen.getByRole("button", { name: "Read full critiques" }).click();
    await expect.element(screen.getByText("Full critique for opinion-a")).toBeVisible();
    await expect.element(screen.getByText("Full critique for opinion-b")).toBeVisible();
    expect(
      read.mock.calls.map(([, request]) => [request.input.artifactId, request.input.byteOffset]),
    ).toEqual([
      ["opinion-a", 0],
      ["opinion-a", 10],
      ["opinion-b", 0],
    ]);
    await screen.getByRole("button", { name: "Read full critiques" }).click();
    await screen.getByRole("button", { name: "Read full critiques" }).click();
    expect(read).toHaveBeenCalledTimes(3);
    await screen.getByRole("button", { name: "Another round" }).click();
    await vi.waitFor(() => expect(control).toHaveBeenCalledOnce());
    expect(control.mock.calls[0]?.[1]).toMatchObject({
      environmentId: test.environmentId,
      input: {
        threadId,
        requestId: expect.any(String),
        waveId: wave.id,
        expectedRevision: 4,
        command: "next_round",
      },
    });
  });

  it("starts a unanimous Council compact and expands the details on demand", async () => {
    const agreed = {
      ...summary,
      unanimous: true,
      options: [{ ...summary.options[0]!, opinionRefs: ["opinion-a", "opinion-b"] }],
    };
    const wave = workbenchWave(threadId, { status: "succeeded", summary: agreed });
    using test = fixture("unanimous", workbenchSnapshot(threadId, { waves: [wave], attempts }));
    await using screen = await render(
      test.wrap(<CouncilCard environmentId={test.environmentId} wave={wave} />),
    );
    const button = screen.getByRole("button", { name: /Council agreed/ });
    await expect.element(button).toBeVisible();
    await expect.element(screen.getByText("Limits impact")).not.toBeInTheDocument();
    await button.click();
    await expect.element(screen.getByText("Limits impact")).toBeVisible();
  });

  it("shows a Probe's own evidence and opens its cited file", async () => {
    const wave = workbenchWave(threadId, {
      kind: "probe",
      status: "succeeded",
      completedAt: workbenchTime,
    });
    const snapshot = workbenchSnapshot(threadId);
    const evidence = {
      kind: "evidence" as const,
      blockId: "probe-pin",
      blockVersion: 1,
      lockedByHuman: false,
      order: 1,
      createdAt: workbenchTime,
      updatedAt: workbenchTime,
      content: {
        claim: "Retry limit lives here",
        attemptId: "attempt-a",
        observedAt: workbenchTime,
        source: { kind: "git" as const, path: "src/retries.ts", line: 17, sha: "c".repeat(40) },
      },
    };
    using test = fixture(
      "probe",
      workbenchSnapshot(threadId, {
        waves: [wave],
        attempts,
        spec: { ...snapshot.spec!, blocks: [...snapshot.spec!.blocks, evidence] },
      }),
    );
    await using screen = await render(
      test.wrap(<ProbeSummaryRow environmentId={test.environmentId} wave={wave} />),
    );
    await screen.getByRole("button", { name: "retries.ts:17" }).click();
    expect(
      selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, test.ref),
    ).toMatchObject({
      activeSurfaceId: "file:src/retries.ts",
      surfaces: [{ kind: "file", revealLine: 17 }],
    });
    await screen.getByRole("button", { name: "Probe" }).click();
    await expect.element(screen.getByText("Retry limit lives here")).toBeVisible();
  });
});

describe("Diff audit", () => {
  const common = {
    id: "diff",
    title: "Changes",
    diff: "+added line",
    diffHash: "hash",
    truncated: false,
    files: [],
  };
  it.each([
    {
      source: {
        ...common,
        kind: "working-tree",
        baseRef: null,
        headRef: null,
      } as ReviewDiffPreviewSource,
      target: { kind: "diff" },
    },
    {
      source: {
        ...common,
        kind: "commit",
        baseRef: "a".repeat(40),
        headRef: "b".repeat(40),
      } as ReviewDiffPreviewSource,
      target: { kind: "diff", baseSha: "a".repeat(40), headSha: "b".repeat(40) },
    },
  ])(
    "starts a read-only Council against the selected $source.kind diff",
    async ({ source, target }) => {
      using test = fixture(`diff-${source.kind}`, workbenchSnapshot(threadId));
      await using screen = await render(
        test.wrap(<DiffAuditButton thread={test.ref} source={source} />),
      );
      using start = vi
        .spyOn(api.startWave, "run")
        .mockReturnValue(Effect.succeed({ seq: 2, specRevision: 2 }));
      await screen.getByRole("button", { name: "Audit diff with Council" }).click();
      await vi.waitFor(() => expect(start).toHaveBeenCalledOnce());
      expect(start.mock.calls[0]?.[1]).toMatchObject({
        environmentId: test.environmentId,
        input: { threadId, requestId: expect.any(String), kind: "council", target },
      });
    },
  );

  it("does not offer to audit an empty or unpinned historical diff", async () => {
    using test = fixture("diff-unavailable", workbenchSnapshot(threadId));
    const source: ReviewDiffPreviewSource = {
      ...common,
      kind: "branch-range",
      baseRef: "main",
      headRef: "HEAD",
    };
    await using screen = await render(
      test.wrap(<DiffAuditButton thread={test.ref} source={source} />),
    );
    await expect
      .element(screen.getByRole("button", { name: "Audit diff with Council" }))
      .not.toBeInTheDocument();
    await screen.rerender(
      test.wrap(
        <DiffAuditButton
          thread={test.ref}
          source={{ ...source, kind: "working-tree", diff: "" }}
        />,
      ),
    );
    await expect
      .element(screen.getByRole("button", { name: "Audit diff with Council" }))
      .not.toBeInTheDocument();
  });
});
