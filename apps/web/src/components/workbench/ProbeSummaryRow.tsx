import { useWorkbench } from "./useWorkbench";
import { WaveControls, currentParticipants } from "./WaveControls";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react";
import { ChevronDownIcon, ScanSearchIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "../../lib/utils";
import { Button } from "../ui/button";
import { Pin } from "./EvidencePins";
import type { WaveRowProps } from "./WaveRow";

export function ProbeSummaryRow({ environmentId, wave }: WaveRowProps) {
  const gt = useGT();
  const m = useMessages();
  const thread = { environmentId, threadId: wave.parentThreadId };
  const editor = useWorkbench(thread);
  const { snapshot, error } = editor;
  const attempts = snapshot?.attempts.filter((a) => a.waveId === wave.id) ?? [];
  const rows = currentParticipants(wave, attempts);
  const ids = new Set(attempts.map((a) => a.id));
  const pins =
    snapshot?.spec?.blocks.flatMap((b) =>
      b.kind === "evidence" && ids.has(b.content.attemptId) ? [b] : [],
    ) ?? [];
  const [open, setOpen] = useState(false);
  const count = pins.length;
  const elapsed = Date.parse(wave.completedAt ?? wave.updatedAt) - Date.parse(wave.createdAt);
  const status = {
    succeeded: gt`Evidence found · ${{ count }}`,
    queued: gt`Queued`,
    running: gt`Probing`,
    failed: gt`Failed`,
    cancelled: gt`Cancelled`,
    waiting: gt`Waiting`,
  };
  return (
    <section className="min-w-0 text-xs text-muted-foreground">
      <div className="flex h-8 items-center gap-1.5">
        <ScanSearchIcon
          className={cn(
            "size-3.5 shrink-0",
            wave.status === "failed" ? "text-destructive" : "text-info-foreground",
          )}
        />
        <span className="shrink-0 font-medium">
          {status[wave.status]}
          {wave.completedAt ? " · " + formatDuration(elapsed, m) : ""}
        </span>
        <div className="flex min-w-0 flex-1 gap-1 overflow-x-auto">
          {pins.map((b) => (
            <Pin key={b.blockId} item={b.content} thread={thread} />
          ))}
        </div>
        <WaveControls wave={wave} rows={rows} attemptCount={attempts.length} editor={editor} />
        <Button
          variant="ghost-muted"
          size="icon-xs"
          aria-label={gt`Probe`}
          aria-expanded={open}
          onClick={() => setOpen(!open)}
        >
          <ChevronDownIcon className={cn(open && "rotate-180")} />
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-destructive">
          {error}
        </p>
      )}
      {open && (
        <p className="overflow-x-auto whitespace-nowrap ps-5">
          {rows.find((a) => a.error)?.error ??
            (pins.map((b) => b.content.claim).join(" · ") || wave.intent)}
        </p>
      )}
    </section>
  );
}
