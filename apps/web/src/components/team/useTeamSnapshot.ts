import { isTeamTerminal } from "@t3tools/client-runtime/team";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, TeamSnapshot, ThreadId } from "@t3tools/contracts";
import { useEffect, useState } from "react";
import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

export function useTeamVisibility() {
  const [visible, setVisible] = useState(false);
  function observe(element: HTMLElement | null) {
    if (!element) return;
    const doc = element.ownerDocument;
    let inView = false;
    const update = () => setVisible(inView && !doc.hidden);
    const Observer = doc.defaultView?.IntersectionObserver ?? IntersectionObserver;
    const observer = new Observer((entries) => {
      inView = entries.at(-1)?.isIntersecting === true;
      update();
    });
    observer.observe(element);
    doc.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      doc.removeEventListener("visibilitychange", update);
    };
  }
  return { visible, observe };
}

export function useTeamSnapshot(
  environmentId: EnvironmentId,
  threadId: ThreadId,
  teamId: string,
  enabled: boolean,
  revision?: number,
) {
  const canRead = useAtomValue(serverEnvironment.team.get.permissionAtom(environmentId));
  const get = useStableCallback(
    useAtomCommand(serverEnvironment.team.get, { reportFailure: false }),
  );
  const [loaded, setLoaded] = useState<{
    environmentId: EnvironmentId;
    threadId: ThreadId;
    teamId: string;
    snapshot: TeamSnapshot | null;
  }>();
  const snapshot =
    loaded?.environmentId === environmentId &&
    loaded.threadId === threadId &&
    loaded.teamId === teamId
      ? loaded.snapshot
      : undefined;
  const complete =
    !!snapshot && isTeamTerminal(snapshot.status) && snapshot.revision >= (revision ?? 0);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- terminal snapshots leave the live projection and must be read by fixed id
  useEffect(() => {
    if (!enabled || !canRead || complete) return;
    const controller = new AbortController();
    const { signal } = controller;
    void get({ environmentId, input: { threadId, teamId } }, { signal }).then((result) => {
      if (signal.aborted) return;
      const run = result._tag === "Success" ? result.value.activeRun : null;
      setLoaded({
        environmentId,
        threadId,
        teamId,
        snapshot:
          run?.teamId === teamId &&
          run.parentThreadId === threadId &&
          (revision === undefined || run.revision >= revision)
            ? run
            : null,
      });
    });
    return () => controller.abort();
  }, [enabled, canRead, environmentId, threadId, teamId, get, revision, complete]);
  return canRead ? snapshot : null;
}
