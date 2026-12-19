import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useAtomValue } from "@effect/atom-react";
import type { ReviewDiffPreviewSource, ScopedThreadRef, WaveTarget } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { ShieldCheckIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { serverEnvironment } from "../../state/server";
import { Button } from "../ui/button";
import { useWorkbench } from "./useWorkbench";
import { showWave } from "./waveNavigation";

const sha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
function targetFor(source: ReviewDiffPreviewSource): WaveTarget | null {
  if (!source.files?.length && !source.diff.trim()) return null;
  if (source.kind === "working-tree") return { kind: "diff" };
  if (source.kind === "branch-range") {
    if (source.mergeBase === "HEAD") return { kind: "diff" };
    const base = source.mergeBase ?? source.baseRef;
    return base && sha.test(base) ? { kind: "diff", baseSha: base } : null;
  }
  return source.baseRef && source.headRef && sha.test(source.baseRef) && sha.test(source.headRef)
    ? { kind: "diff", baseSha: source.baseRef, headSha: source.headRef }
    : null;
}

export function DiffAuditButton({
  thread,
  source,
}: {
  thread: ScopedThreadRef;
  source: ReviewDiffPreviewSource;
}) {
  const gt = useGT();
  const view = useOwnerWindow();
  const available = useAtomValue(serverEnvironment.workbench.availableAtom(thread.environmentId));
  const { snapshot, canStart, pending, change, error } = useWorkbench(thread);
  const [requested, setRequested] = useState<string | null>(null);
  const wave = snapshot?.waves.find((w) => w.id === requested);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveal the audit after its subscribed row has entered the virtual timeline
  useEffect(() => {
    if (!wave) return;
    const frame = view.requestAnimationFrame(() => {
      showWave(thread, wave.id, view);
      setRequested(null);
    });
    return () => view.cancelAnimationFrame(frame);
  }, [wave, thread, view]);
  const target = targetFor(source);
  if (!available || !canStart || !target) return null;
  const audit = async () => {
    const result = await change({
      start: {
        kind: "council",
        target,
        intent: gt`Independently audit this Git diff for regressions, missing tests and safety issues. Cite affected files and lines, and recommend whether to accept the changes.`,
      },
    });
    if (result.ok && result.value.wave) setRequested(result.value.wave.id);
  };
  const label = gt`Audit diff with Council`;
  return (
    <>
      <SharedTooltipTrigger
        label={label}
        render={
          <Button
            variant="ghost-muted"
            size="xs"
            aria-label={label}
            disabled={pending}
            onClick={() => void audit()}
          />
        }
      >
        <ShieldCheckIcon />
        <span className="hidden @[42rem]/diff-header:inline">{label}</span>
      </SharedTooltipTrigger>
      {error && (
        <SharedTooltipTrigger
          label={error}
          render={<span role="alert" className="max-w-48 text-xs wrap-anywhere text-destructive" />}
        >
          {error}
        </SharedTooltipTrigger>
      )}
    </>
  );
}
