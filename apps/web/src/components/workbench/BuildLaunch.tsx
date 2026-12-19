import { useAtomValue } from "@effect/atom-react";

import type {
  BuildGate,
  BuildSlice,
  ModelSelection,
  ProjectId,
  ScopedThreadRef,
  SpecBlock,
  WorkbenchGetResult,
} from "@t3tools/contracts";
import { msg, useGT, type M } from "gt-react";
import { ZapIcon, ShieldCheckIcon, CornerDownLeftIcon, ArrowRightIcon } from "lucide-react";
import { useState } from "react";
import { useComposerDraftStore, type ComposerThreadTarget } from "../../composerDraftStore";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { newMessageId } from "../../lib/utils";
import { Button, InlineButton } from "../ui/button";
import type { ComposerBannerStackItem } from "../chat/ComposerBannerStack";
import type { ThreadNowItem } from "../chat/ThreadNow";
import { ModelChoice } from "./ModelChoice";
import { isReadOnlyModel, readyModels } from "./modelPool";
import { toastManager } from "../ui/toast";

export interface BuildLaunch {
  intent: string;
  slices: readonly BuildSlice[];
  gate: BuildGate;
  fromSpec?: boolean;
  execute: ModelSelection | null;
  challenge: ModelSelection | null;
}
const setLaunch = (target: ComposerThreadTarget, launch: BuildLaunch | null) =>
  useComposerDraftStore.getState().setWaveDraft(target, launch ? { kind: "build", launch } : null);
export function specSlices(blocks: readonly SpecBlock[]): BuildSlice[] {
  return blocks
    .filter((block) => block.kind === "slice")
    .map(({ blockId, content }) => ({
      id: blockId,
      title: content.title,
      task: content.task,
      dependsOn: content.dependsOn,
      ...(content.allowedPaths ? { allowedPaths: content.allowedPaths } : {}),
    }));
}
export function armBuild(
  ref: ComposerThreadTarget,
  launch: Omit<BuildLaunch, "gate" | "challenge">,
) {
  setLaunch(ref, {
    ...launch,
    challenge: null,
    gate: { executable: "git", args: ["diff", "--check", "{baseSha}", "HEAD", "--"] },
  });
}
function Choices({
  target,
  thread,
  projectId,
  launch,
}: {
  target: ComposerThreadTarget;
  thread: ScopedThreadRef;
  projectId: ProjectId | null;
  launch: BuildLaunch;
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const pool = config ? readyModels(config, projectId) : [];
  const change = (patch: Partial<BuildLaunch>) => setLaunch(target, { ...launch, ...patch });
  return (
    <span className="inline-flex min-w-0 items-center gap-1 align-middle">
      <span className="max-w-28 truncate rounded-full border bg-background/60">
        <ModelChoice
          compact
          autoLabel={gt`Auto`}
          value={launch.execute}
          label={gt`Execution model`}
          pool={pool}
          disabled={!pool.length}
          onChange={(execute) => change({ execute })}
        />
      </span>
      <ArrowRightIcon className="size-3 shrink-0" />
      <span className="inline-flex max-w-32 items-center truncate rounded-full border bg-background/60 ps-1.5">
        <ShieldCheckIcon className="size-3 shrink-0" />
        <ModelChoice
          compact
          value={launch.challenge}
          label={gt`Audit model`}
          pool={pool.filter(isReadOnlyModel)}
          disabled={!pool.length}
          onChange={(challenge) => change({ challenge })}
        />
      </span>
    </span>
  );
}
export function useBuildBanner({
  target,
  ref,
  snapshot,
  projectId,
  startBuild,
}: {
  target: ComposerThreadTarget;
  ref: ScopedThreadRef | null;
  snapshot: WorkbenchGetResult | null | undefined;
  projectId: ProjectId | null;
  startBuild: (launch: BuildLaunch) => Promise<boolean>;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const local = useComposerDraftStore((s) => s.getComposerDraft(target)?.waveDraft?.launch);
  const resolve = useAtomCommand(serverEnvironment.workbench.resolveAction, {
    reportFailure: false,
  });
  const [busy, setBusy] = useState(false);
  const action = snapshot?.actions.find(
    (a) =>
      a.kind === "request_capability" && snapshot.waves.some((w) => w.id === a.waveId && w.build),
  );
  const proposal = snapshot?.waves.find((w) => w.id === action?.waveId)?.build;
  if (!ref || (!local && !proposal)) return null;
  const count = local?.slices.length ?? proposal!.slices.length;
  const apply = async (accept: boolean) => {
    if (local) {
      if (!accept || (await startBuild(local))) {
        for (const current of [target, ref]) {
          if (
            useComposerDraftStore.getState().getComposerDraft(current)?.waveDraft?.launch === local
          )
            setLaunch(current, null);
        }
      }
    } else if (action) {
      const result = await resolve({
        environmentId: ref.environmentId,
        input: {
          ...action,
          threadId: ref.threadId,
          requestId: newMessageId(),
          decision: accept ? "accept" : "reject",
        },
      });
      if (result._tag === "Failure")
        toastManager.add({ type: "error", title: gt`Could not start build.` });
    }
  };
  const submit = (accept: boolean) => {
    if (busy) return;
    setBusy(true);
    return apply(accept).finally(() => setBusy(false));
  };
  return {
    id: "build-launch",
    variant: "info",
    icon: <ZapIcon />,
    title: gt`Build · ${{ count }}`,
    description: local ? (
      <Choices target={target} thread={ref} projectId={projectId} launch={local} />
    ) : (
      <span>
        {proposal!.slices.map((s) => s.model.model).join(", ")} → {proposal!.challenge.model}
      </span>
    ),
    actions: (
      <Button
        size="xs"
        disabled={busy}
        aria-label={gt`Start build`}
        title={(local?.slices ?? proposal?.slices)?.map((slice) => slice.title).join("\n")}
        ref={(element) => {
          if (local && element) element.focus({ preventScroll: true });
        }}
        onClick={() => void submit(true)}
      >
        {gt`Start`}
        <CornerDownLeftIcon />
      </Button>
    ),
    dismissLabel: gt`Cancel`,
    onDismiss: () => void submit(false),
  };
}

export function buildProgress(
  snapshot: WorkbenchGetResult,
  open: () => unknown,
  m: M,
): ThreadNowItem | null {
  const wave = snapshot.waves.findLast(
    (w) =>
      w.build &&
      (w.status === "running" || w.status === "waiting") &&
      !snapshot.actions.some((a) => a.waveId === w.id && a.kind === "request_capability"),
  );
  const build = wave?.build;
  if (!build || !wave) return null;
  const attempts = snapshot.attempts.filter((a) => a.waveId === wave.id);
  const count = build.slices.filter(
    (s) => attempts.findLast((a) => a.slotId === s.id)?.status === "succeeded",
  ).length;
  const stats = build.candidates.find((c) => c.id === build.candidateId)?.diffStats;
  const ready = snapshot.actions.some((a) => a.waveId === wave.id && a.kind === "publish_checkout");
  const phase = ready
    ? m(msg("Ready to merge"))
    : wave.waitReasons.includes("input_changed")
      ? m(msg("Spec changed"))
      : build.gate.status === "passed"
        ? m(msg("Audit"))
        : build.gate.status !== "pending"
          ? m(msg("CLI gate"))
          : null;
  return {
    id: wave.id,
    icon: <ZapIcon />,
    title: (
      <span className="truncate">
        {m(msg("Build"))} {count}/{build.slices.length}
        {phase ? " · " + phase : ""}
      </span>
    ),
    ...(stats
      ? {
          description: (
            <span dir="ltr">
              +{stats.additions} −{stats.deletions}
            </span>
          ),
        }
      : {}),
    actions: (
      <InlineButton onClick={() => open()}>
        {ready ? m(msg("View and merge")) : m(msg("View"))}
      </InlineButton>
    ),
  };
}
