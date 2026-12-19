import type {
  ThreadId,
  WorkbenchFrame,
  WorkbenchGetResult,
  WorkbenchIndexEntry,
} from "@t3tools/contracts";

export interface WorkbenchIndex {
  readonly seq: number;
  readonly entries: ReadonlyMap<ThreadId, WorkbenchIndexEntry>;
}
export function foldWorkbenchIndex(
  current: WorkbenchIndex | null,
  frame: WorkbenchFrame,
): WorkbenchIndex | null {
  if (frame.type === "index")
    return current && current.seq > frame.seq
      ? current
      : { seq: frame.seq, entries: new Map(frame.entries.map((entry) => [entry.threadId, entry])) };
  if (frame.type !== "index_delta" || (current && frame.seq <= current.seq)) return current;
  if (!current || frame.seq !== current.seq + 1) return null;
  return {
    seq: frame.seq,
    entries: new Map(current.entries).set(frame.entry.threadId, frame.entry),
  };
}

function mergeRows<T extends { readonly id: string }>(
  current: readonly T[],
  changed: readonly T[],
) {
  const rows = new Map(current.map((row) => [row.id, row]));
  for (const row of changed) rows.set(row.id, row);
  return [...rows.values()];
}
export function foldWorkbenchFrame(
  current: WorkbenchGetResult | null,
  frame: WorkbenchFrame,
  threadId: ThreadId,
): WorkbenchGetResult | null {
  if (frame.type === "snapshot")
    return frame.state.threadId === threadId && (!current || frame.state.seq >= current.seq)
      ? frame.state
      : current;
  if (
    frame.type !== "delta" ||
    frame.threadId !== threadId ||
    (current && frame.seq <= current.seq)
  )
    return current;
  if (!current || frame.seq !== current.seq + 1) return null;
  return {
    threadId,
    seq: frame.seq,
    spec: frame.spec ?? current.spec,
    waves: frame.wave ? mergeRows(current.waves, [frame.wave]) : current.waves,
    attempts: frame.attempts ? mergeRows(current.attempts, frame.attempts) : current.attempts,
    actions: frame.actions ?? current.actions,
    proposals: frame.proposals ?? current.proposals,
  };
}
