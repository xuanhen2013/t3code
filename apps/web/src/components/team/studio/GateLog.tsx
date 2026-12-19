import type { EnvironmentId, ThreadId, TeamNodeState } from "@t3tools/contracts";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";
import { useGT } from "gt-react";
import { useEffect, useState } from "react";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { CommandOutputPanel } from "../../chat/CommandOutputPanel";
import { InlineButton } from "../../ui/button";
import { useTeamVisibility } from "./BuildStatus";

export function GateLog({
  environmentId,
  threadId,
  gate,
  complete = false,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
  gate: NonNullable<TeamNodeState["gate"]>;
  complete?: boolean;
}) {
  const gt = useGT();
  const read = useStableCallback(
    useAtomCommand(serverEnvironment.workbench.readArtifact, { reportFailure: false }),
  );
  const [log, setLog] = useState({ text: "", nextByteOffset: 0, eof: false });
  const [failed, setFailed] = useState(false);
  const { visible, observe } = useTeamVisibility();
  const { artifactId } = gate;
  const { nextByteOffset } = log;
  const needsPage = !failed && (complete ? !log.eof : nextByteOffset < gate.outputBytes);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consume the server's byte cursor only while the gate log is visible
  useEffect(() => {
    if (!visible || !needsPage) return;
    const controller = new AbortController();
    void read(
      {
        environmentId,
        input: {
          threadId,
          kind: "gate_log",
          artifactId,
          byteOffset: nextByteOffset,
          byteLimit: 65536,
        },
      },
      { signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (
        result._tag === "Failure" ||
        (!result.value.eof && result.value.nextByteOffset <= nextByteOffset)
      ) {
        setFailed(true);
      } else {
        setLog((previous) =>
          previous.nextByteOffset === result.value.byteOffset
            ? {
                text: previous.text + result.value.text,
                nextByteOffset: result.value.nextByteOffset,
                eof: result.value.eof,
              }
            : previous,
        );
      }
    });
    return () => controller.abort();
  }, [environmentId, threadId, artifactId, read, nextByteOffset, needsPage, visible]);
  return (
    <div
      ref={observe}
      className="mt-1 min-w-0 rounded-md bg-muted/60 p-2 font-mono text-xs whitespace-pre-wrap"
    >
      <CommandOutputPanel
        output={normalizeTerminalOutput(log.text, Math.max(log.text.length, 1))}
        running={(!complete && gate.exitCode === undefined) || needsPage}
      />
      {failed ? (
        <InlineButton onClick={() => setFailed(false)}>{gt`Retry loading output`}</InlineButton>
      ) : null}
    </div>
  );
}
