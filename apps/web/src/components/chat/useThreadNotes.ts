import { useAtomValue } from "@effect/atom-react";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2Subagent } from "@t3tools/contracts/orchestrationV2";
import type { ThreadMemoryChange, ThreadMemorySnapshot } from "@t3tools/contracts/threadMemory";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { randomUUID } from "~/lib/utils";
import { useEnvironmentQuery } from "~/state/query";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { toastManager } from "../ui/toast";

export function useThreadNotes(threadRef: ScopedThreadRef, visible: boolean, canOperate: boolean) {
  const gt = useGT();
  const { environmentId, threadId } = threadRef;
  const memory = serverEnvironment.threadMemory;
  const enabled = useAtomValue(memory.enabledAtom(environmentId));
  const permission = useAtomValue(memory.update.permissionAtom(environmentId));
  const query = useEnvironmentQuery(
    visible && enabled ? memory.subscribe({ environmentId, input: { threadId } }) : null,
  );
  const send = useAtomCommand(memory.update, { reportFailure: false, reportDefect: false });
  const [tab, setTab] = useState<"agents" | "notes" | "edit">("agents");
  const [received, setReceived] = useState<ThreadMemorySnapshot | null>(null);
  const [seen, setSeen] = useState<number | null>(null);
  const [hint, setHint] = useState<number | null>(null);
  const snapshot =
    query.data && (!received || received.revision < query.data.revision) ? query.data : received;
  if (snapshot !== received) setReceived(snapshot);
  const showing = enabled && tab !== "agents";
  if (snapshot && (seen === null || showing) && seen !== snapshot.revision)
    setSeen(snapshot.revision);
  const updated =
    snapshot?.blocks.findLast(
      (block) => block.authorDriverKind || block.sourceTaskId || block.author !== "user",
    )?.revision ?? 0;
  const unread = !showing && seen !== null && updated > seen;
  const writable = enabled && permission && canOperate && !query.error && !!snapshot;
  const update = async (change: ThreadMemoryChange) => {
    if (!writable) return false;
    const result = await send({ environmentId, input: { threadId, change } });
    if (result._tag !== "Success") return false;
    const { snapshot: next, status } = result.value;
    setReceived((previous) => (!previous || next.revision >= previous.revision ? next : previous));
    if (status === "revision_conflict") return false;
    if (change.kind === "append") setHint(next.revision);
    return true;
  };
  const append = async (agent: OrchestrationV2Subagent, text: string) => {
    const ok = await update({
      kind: "append",
      text: text.trim(),
      requestId: randomUUID(),
      sourceThreadId: agent.childThreadId ?? agent.threadId,
      sourceTaskId: agent.id,
    });
    if (!ok)
      toastManager.add({ type: "error", title: gt`Could not save shared notes. Try again.` });
    return ok;
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expire the edit shortcut three seconds after the latest append
  useEffect(() => {
    if (hint === null) return;
    const timer = setTimeout(() => setHint(null), 3000);
    return () => clearTimeout(timer);
  }, [hint]);
  const remote = query.failure && "code" in query.failure && query.failure.code === "remote_family";
  return {
    enabled,
    showing,
    unread,
    tab,
    setTab,
    snapshot,
    writable,
    update,
    append,
    hint,
    error: remote
      ? gt`Shared notes are only available on the machine that delegated this task.`
      : query.error
        ? gt`Could not load shared notes.`
        : null,
    retry: query.refresh,
  };
}
