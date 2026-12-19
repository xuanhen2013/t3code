import { RegistryContext, useAtomInitialValues } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  WorkbenchRpcError,
  type AttemptSummary,
  type CouncilSummary,
  type PendingAction,
  type ReviewDiffPreviewSource,
  type SpecProposal,
  type WorkbenchGetResult,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import { Atom, AtomRegistry } from "effect/reactivity";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";

import "~/index.css";
import { render } from "../../../test/render";
import { workbenchSnapshot, workbenchTime, workbenchWave } from "../../../test/workbenchFixtures";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { LivingSpecPanel } from "./LivingSpecPanel";
import { CouncilCard } from "./CouncilCard";
import { DiffAuditButton } from "./DiffAuditButton";
import { ProbeSummaryRow } from "./ProbeSummaryRow";

const threadId = ThreadId.make("workbench-panel-thread");
const api = serverEnvironment.workbench;
const digest = "a".repeat(64);

function fixture(name: string, snapshot: WorkbenchGetResult, canOperate = true) {
  const environmentId = EnvironmentId.make(`workbench-panel-${name}`);
  const ref = scopeThreadRef(environmentId, threadId);
  const registry = AtomRegistry.make();
  const atom = api.threadAtom(ref);
  function Seeded({ children }: { children: ReactNode }) {
    useAtomInitialValues([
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

describe("Living Spec", () => {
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
