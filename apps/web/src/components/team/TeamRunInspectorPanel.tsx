import { useAtomValue } from "@effect/atom-react";
import { appendTeamArtifact } from "@t3tools/client-runtime/team";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthTerminalReadScope,
  type EnvironmentId,
  type TeamCommand,
  type TeamNodeState,
  type TeamPublishOutcome,
  type TeamSnapshot,
  type ThreadId,
} from "@t3tools/contracts";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";
import { msg, useGT, useMessages } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { useOpenInPreferredEditor } from "../../editorPreferences";
import { useStableCallback } from "../../hooks/useStableCallback";
import { useQuietThreadShell } from "../../state/entities";
import { useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { CommandOutputPanel } from "../chat/CommandOutputPanel";
import { useThreadNowDisclosure } from "../chat/ThreadNow";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { toastManager } from "../ui/toast";

export interface TeamControls {
  readonly environmentId: EnvironmentId;
  readonly run: TeamSnapshot;
  readonly canOperate: boolean;
  readonly onOpenWorker: (id: ThreadId) => void;
  readonly onCommand: (command: TeamCommand) => void;
}

const outcomes = {
  published: msg("Published"),
  partial: msg("Partially published"),
  patch_kept: msg("Patch kept"),
  conflict: msg("Merge conflict"),
  none: msg("Nothing published"),
};

export function PublishOutcome({ outcome }: { outcome: TeamPublishOutcome }) {
  const m = useMessages();
  return (
    <Badge variant={outcome === "conflict" || outcome === "partial" ? "warning" : "secondary"}>
      {m(outcomes[outcome])}
    </Badge>
  );
}

export const statusLabels = {
  running: msg("Running"),
  blocked: msg("Blocked"),
  succeeded: msg("Succeeded"),
  skipped: msg("Skipped"),
  pending: msg("Pending"),
  cancelled: msg("Cancelled"),
  failed: msg("Failed"),
};

function GateLog({
  environmentId,
  teamId,
  gate,
}: {
  environmentId: EnvironmentId;
  teamId: string;
  gate: NonNullable<TeamNodeState["gate"]>;
}) {
  const gt = useGT();
  const read = useStableCallback(
    useAtomCommand(serverEnvironment.team.readArtifact, { reportFailure: false }),
  );
  const [log, setLog] = useState({ text: "", nextByteOffset: 0 });
  const [failed, setFailed] = useState(false);
  const { artifactId } = gate;
  const { nextByteOffset } = log;
  const needsPage = !failed && nextByteOffset < gate.outputBytes;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- consume the server's byte cursor only while the gate log is visible
  useEffect(() => {
    if (!needsPage) return;
    const controller = new AbortController();
    void read(
      {
        environmentId,
        input: { teamId, artifactId, byteOffset: nextByteOffset, byteLimit: 65536 },
      },
      { signal: controller.signal },
    ).then((result) => {
      if (controller.signal.aborted) return;
      if (result._tag === "Failure" || result.value.nextByteOffset <= nextByteOffset) {
        setFailed(true);
      } else {
        setLog((previous) => appendTeamArtifact(previous, result.value));
      }
    });
    return () => controller.abort();
  }, [environmentId, teamId, artifactId, read, nextByteOffset, needsPage]);
  return (
    <div className="mt-1 min-w-0 rounded-md bg-muted/60 p-2 font-mono text-xs whitespace-pre-wrap">
      <CommandOutputPanel
        output={normalizeTerminalOutput(log.text, Math.max(log.text.length, 1))}
        running={gate.exitCode === undefined || needsPage}
      />
      {failed ? (
        <InlineButton onClick={() => setFailed(false)}>{gt`Retry loading output`}</InlineButton>
      ) : null}
    </div>
  );
}

function WorkerPath({
  environmentId,
  threadId,
}: {
  environmentId: EnvironmentId;
  threadId: ThreadId;
}) {
  const worker = useQuietThreadShell(scopeThreadRef(environmentId, threadId));
  return worker?.worktreePath ? (
    <code className="block break-all">{worker.worktreePath}</code>
  ) : null;
}

export function TeamRecovery({ run, environmentId, canOperate, onCommand }: TeamControls) {
  const gt = useGT();
  const editors =
    useAtomValue(serverEnvironment.configValueAtom(environmentId))?.availableEditors ?? [];
  const open = useOpenInPreferredEditor(environmentId, editors);
  const conflict = run.status === "paused_conflict";
  const path = run.integration?.worktreePath;
  if (!conflict && run.status !== "paused_dirty_parent") return null;
  const files = conflict ? run.integration?.conflictedFiles : run.integration?.dirtyParentFiles;
  return (
    <div className="space-y-2">
      <p className="font-medium">
        {conflict ? gt`Merge conflict` : gt`Parent checkout has changes`}
      </p>
      {path ? <code className="block break-all">{path}</code> : null}
      <pre className="max-h-32 overflow-auto">{files?.join("\n")}</pre>
      <div className="flex flex-wrap gap-2">
        {conflict ? (
          <>
            <Button
              size="xs"
              disabled={!canOperate}
              onClick={() => onCommand({ type: "resolveConflict", strategy: "coder" })}
            >{gt`Retry with coder`}</Button>
            {path ? (
              <Button
                size="xs"
                variant="outline"
                disabled={!canOperate || !editors.length}
                onClick={async () => {
                  const result = await open(path, { exactPath: true });
                  if (result._tag === "Failure")
                    toastManager.add({ type: "error", title: gt`Could not open worktree` });
                }}
              >{gt`Open conflict worktree`}</Button>
            ) : null}
            <Button
              size="xs"
              variant="outline"
              disabled={!canOperate}
              onClick={() => onCommand({ type: "resolveConflict", strategy: "manual" })}
            >{gt`Check resolution`}</Button>
          </>
        ) : (
          <Button
            size="xs"
            disabled={!canOperate}
            onClick={() => onCommand({ type: "retry", target: "publish" })}
          >{gt`Retry publish`}</Button>
        )}
        <Button
          size="xs"
          variant="outline"
          disabled={!canOperate}
          onClick={() => onCommand({ type: "skipPublish" })}
        >{gt`Skip publish`}</Button>
      </div>
    </div>
  );
}

export function TeamRunDetails({
  run,
  environmentId,
  controls,
  inStudio,
  onOpenWorker,
}: Pick<TeamControls, "run" | "environmentId" | "onOpenWorker"> & {
  controls?: TeamControls;
  inStudio?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const canReadLogs = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const [tab, setTab] = useState<"tasks" | "ledger">("tasks");
  const { ledger } = run;
  const sections = [
    [gt`Constraints`, ledger.constraints],
    [gt`Contracts`, ledger.contracts],
    [gt`Facts`, ledger.facts],
    [gt`Artifacts`, ledger.stepArtifacts],
  ] as const;
  return (
    <div className="max-h-[50dvh] space-y-3 overflow-auto overscroll-contain text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          aria-pressed={tab === "tasks"}
          variant={tab === "tasks" ? "secondary" : "ghost"}
          onClick={() => setTab("tasks")}
        >{gt`Tasks (DAG)`}</Button>
        <Button
          size="xs"
          aria-pressed={tab === "ledger"}
          variant={tab === "ledger" ? "secondary" : "ghost"}
          onClick={() => setTab("ledger")}
        >
          {gt`Ledger`} · V{run.reqVersion}
        </Button>
        {!inStudio ? (
          <Button
            size="xs"
            variant="outline"
            onClick={() =>
              useRightPanelStore
                .getState()
                .openTeamStudio(scopeThreadRef(environmentId, run.parentThreadId), {
                  coordinatorThreadId: run.parentThreadId,
                  teamId: run.teamId,
                })
            }
          >
            {gt`Team Studio`}
          </Button>
        ) : null}
      </div>
      <p className="font-medium break-words whitespace-pre-wrap">{ledger.goal}</p>
      {controls && (run.status === "paused_conflict" || run.status === "paused_dirty_parent") ? (
        <TeamRecovery {...controls} />
      ) : null}
      {tab === "ledger" ? (
        <>
          <div className="space-y-1 border-s-2 ps-3">
            <div>V1 · {gt`Initial requirements`}</div>
            {ledger.amendments.map((change) => (
              <div key={change.reqVersion}>
                V{change.reqVersion} · {change.summary}
              </div>
            ))}
          </div>
          {sections.map(([title, values]) =>
            Object.keys(values).length ? (
              <section key={title}>
                <h4 className="font-medium">{title}</h4>
                <dl>
                  {Object.entries(values).map(([key, value]) => (
                    <div className="my-1 grid grid-cols-[1fr_3fr] gap-2 break-words" key={key}>
                      <dt className="font-mono">{key}</dt>
                      <dd className="whitespace-pre-wrap">
                        {typeof value === "string" ? value : value.join("\n")}
                      </dd>
                    </div>
                  ))}
                </dl>
              </section>
            ) : null,
          )}
        </>
      ) : run.dag.phases.length === 0 ? (
        <p className="text-muted-foreground">{gt`Planning`}</p>
      ) : (
        run.dag.phases.map((phase) => (
          <section key={phase.id}>
            <h4 className="mb-1 font-medium">{phase.title}</h4>
            <ol className="space-y-2 border-s ps-3">
              {phase.nodes.map((node) => {
                const state = run.nodeStates[node.id];
                const child = state?.childThreadId;
                const retry =
                  controls?.canOperate &&
                  (state?.status === "failed" || state?.status === "blocked") &&
                  run.status === "paused";
                return (
                  <li key={node.id}>
                    <div className="flex flex-wrap items-center gap-1.5">
                      {child ? (
                        <InlineButton onClick={() => onOpenWorker(child)}>
                          {node.title}
                          <ChevronRightIcon />
                        </InlineButton>
                      ) : (
                        <span>{node.title}</span>
                      )}
                      <Badge variant={state?.status === "failed" ? "error" : "secondary"}>
                        {m(statusLabels[state?.status ?? "pending"])}
                      </Badge>
                      {state?.stale ? (
                        <Badge variant="warning">
                          {gt`Stale`} (V{state.basedOnReqVersion})
                        </Badge>
                      ) : null}
                      {state && state.attempt > 1 ? (
                        <Badge variant="outline">
                          {gt`Attempt`} {state.attempt}
                        </Badge>
                      ) : null}
                      {retry ? (
                        <InlineButton
                          onClick={() =>
                            controls.onCommand({
                              type: "retry",
                              target: node.kind === "gate" ? "gate" : "node",
                              nodeId: node.id,
                            })
                          }
                        >{gt`Retry`}</InlineButton>
                      ) : null}
                    </div>
                    <div className="mt-1 space-y-0.5 break-words text-muted-foreground">
                      {node.kind === "agent" ? (
                        <p>
                          {node.capability} ·{" "}
                          {node.isolation === "worktree"
                            ? gt`Isolated worktree`
                            : gt`Shared workspace`}
                          {state?.resolvedModel
                            ? ` · ${state.resolvedModel.instanceId} / ${state.resolvedModel.model}`
                            : null}
                        </p>
                      ) : null}
                      {child ? <WorkerPath environmentId={environmentId} threadId={child} /> : null}
                      {node.dependsOn.length ? (
                        <p>
                          {gt`Depends on`} · {node.dependsOn.join(", ")}
                        </p>
                      ) : null}
                      {state?.output?.summary ? <p>{state.output.summary}</p> : null}
                    </div>
                    {state?.gate ? (
                      canReadLogs ? (
                        <GateLog
                          key={state.gate.artifactId}
                          environmentId={environmentId}
                          teamId={run.teamId}
                          gate={state.gate}
                        />
                      ) : (
                        <p className="text-muted-foreground">{gt`Terminal permission required`}</p>
                      )
                    ) : null}
                  </li>
                );
              })}
            </ol>
          </section>
        ))
      )}
    </div>
  );
}

export function TeamRunInspectorPanel(props: TeamControls) {
  const { open, panelId } = useThreadNowDisclosure();
  return open ? (
    <div id={panelId} className="mb-3 rounded-xl border bg-background p-3">
      <TeamRunDetails
        run={props.run}
        environmentId={props.environmentId}
        onOpenWorker={props.onOpenWorker}
        controls={props}
      />
    </div>
  ) : null;
}
