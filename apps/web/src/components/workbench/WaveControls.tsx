import type { AttemptSummary, WaveSummary } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { RotateCwIcon, XIcon } from "lucide-react";
import { Button } from "../ui/button";
import type { useWorkbench } from "./useWorkbench";

export function currentParticipants(wave: WaveSummary, attempts: readonly AttemptSummary[]) {
  const latest = new Map<string, AttemptSummary>();
  for (const attempt of attempts) {
    if (attempt.round !== wave.round) continue;
    if ((latest.get(attempt.slotId)?.generation ?? 0) < attempt.generation)
      latest.set(attempt.slotId, attempt);
  }
  return [...latest.values()];
}

export function WaveControls({
  wave,
  rows,
  attemptCount,
  editor,
}: {
  wave: WaveSummary;
  rows: readonly AttemptSummary[];
  attemptCount: number;
  editor: ReturnType<typeof useWorkbench>;
}) {
  const gt = useGT();
  if (!editor.canControl) return null;
  const cancel =
    wave.status === "running" || wave.status === "queued" || wave.waitReasons.includes("paused");
  const failed = rows.filter((row) => row.status === "failed" || row.status === "stale");
  if (
    !cancel &&
    (!(wave.status === "failed" || wave.waitReasons.includes("user_decision")) ||
      !failed.length ||
      attemptCount + failed.length > wave.budget.maxAttempts ||
      rows.some(
        (row) => row.status === "running" || row.status === "queued" || row.status === "waiting",
      ))
  )
    return null;
  return (
    <Button
      variant="ghost-muted"
      size="xs"
      disabled={editor.pending}
      onClick={() =>
        void editor.change({
          control: {
            waveId: wave.id,
            expectedRevision: wave.revision,
            command: cancel ? "cancel" : "retry",
          },
        })
      }
    >
      {cancel ? <XIcon /> : <RotateCwIcon />}
      {cancel ? gt`Cancel` : gt`Retry`}
    </Button>
  );
}
