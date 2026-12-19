import type { TaskLedger } from "@t3tools/contracts";

const sections = ["constraints", "contracts", "facts", "stepArtifacts"] as const;
const snapshotBytes = 3 * 1024;

export function renderWorkerPromptSnapshot(ledger: TaskLedger): string {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  const header = `Requirements V${ledger.reqVersion}`;
  const lines = [header];
  let remaining = snapshotBytes - header.length;
  let clipped = false;
  const add = (line: string, limit: number) => {
    if (remaining < 10) {
      clipped = true;
      return;
    }
    const bytes = new Uint8Array(Math.min(limit, remaining - 8));
    const { read, written } = encoder.encodeInto(line, bytes);
    const cut = read < line.length;
    clipped ||= cut;
    lines.push(decoder.decode(bytes.subarray(0, written)) + (cut ? "…" : ""));
    remaining -= written + 1 + (cut ? 3 : 0);
  };
  add(`Goal: ${ledger.goal}`, 768);
  const latest = ledger.amendments.at(-1);
  if (latest) add(`Amendment V${latest.reqVersion}: ${latest.summary}`, 384);
  for (const section of sections) {
    for (const key of Object.keys(ledger[section]).sort()) {
      add(`${section}.${key} = ${JSON.stringify(ledger[section][key])}`, 384);
      if (remaining < 10) break;
    }
  }
  if (clipped && remaining >= 4) lines.push("…");
  return lines.join("\n");
}

type LedgerValue = string | readonly string[] | undefined;

export interface TeamAmendmentDiff {
  readonly reqVersion: number;
  readonly changedKeys: readonly string[];
  readonly changes: readonly {
    readonly key: string;
    readonly before: LedgerValue;
    readonly after: LedgerValue;
  }[];
}

export function diffTaskLedgers(before: TaskLedger, after: TaskLedger): TeamAmendmentDiff {
  const changes: Array<TeamAmendmentDiff["changes"][number]> = [];
  if (before.goal !== after.goal)
    changes.push({ key: "goal", before: before.goal, after: after.goal });
  for (const section of sections) {
    const from = before[section];
    const to = after[section];
    const keys = new Set([...Object.keys(from), ...Object.keys(to)]);
    for (const key of [...keys].sort()) {
      const a = Object.hasOwn(from, key) ? from[key] : undefined;
      const b = Object.hasOwn(to, key) ? to[key] : undefined;
      if (
        a === b ||
        (Array.isArray(a) &&
          Array.isArray(b) &&
          a.length === b.length &&
          a.every((v, i) => v === b[i]))
      )
        continue;
      changes.push({ key: `${section}.${key}`, before: a, after: b });
    }
  }
  return { reqVersion: after.reqVersion, changedKeys: changes.map(({ key }) => key), changes };
}

export function checkWorkerOutputVersion(input: {
  readonly basedOnReqVersion: number;
  readonly ledger: Pick<TaskLedger, "reqVersion">;
  readonly reads?: readonly string[];
  readonly changes: readonly Pick<TeamAmendmentDiff, "reqVersion" | "changedKeys">[];
}): "current" | "stale" | "revalidated" {
  const { basedOnReqVersion, ledger, reads, changes } = input;
  if (!Number.isSafeInteger(basedOnReqVersion) || basedOnReqVersion < 1) return "stale";
  if (basedOnReqVersion === ledger.reqVersion) return "current";
  if (basedOnReqVersion > ledger.reqVersion || !reads?.length) return "stale";

  const history = new Set<number>();
  for (const { reqVersion, changedKeys } of changes) {
    if (
      !Number.isSafeInteger(reqVersion) ||
      reqVersion <= basedOnReqVersion ||
      reqVersion > ledger.reqVersion
    )
      continue;
    history.add(reqVersion);
    for (const key of changedKeys) {
      if (
        key === "goal" ||
        reads.some(
          (read) =>
            read === "*" ||
            read === key ||
            key.startsWith(`${read.replace(/\.\*$/, "")}.`) ||
            key.slice(key.indexOf(".") + 1) === read,
        )
      )
        return "stale";
    }
  }
  // Even if a key changed back, a gap in amendment history cannot prove the old work safe.
  return history.size === ledger.reqVersion - basedOnReqVersion ? "revalidated" : "stale";
}
