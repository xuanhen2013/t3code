import { AuthTerminalReadScope, type TeamDagNode } from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MergeIcon, PackageCheckIcon, ShieldCheckIcon } from "lucide-react";
import { useEnvironmentScope } from "../../../state/session";
import { ShellCommandBlock } from "../../chat/ShellCommandBlock";
import { Badge } from "../../ui/badge";
import { formatGateCommand, NodeStatus, PublishOutcome } from "../teamPresentation";
import { GateLog } from "./GateLog";
import { nodeInteraction, type Studio } from "./teamStudio";
import { RevisionPair } from "./TeamTriageBanner";

export function GateDetails({
  studio,
  node,
}: {
  studio: Studio;
  node: Extract<TeamDagNode, { kind: "gate" }>;
}) {
  const gt = useGT();
  const {
    controls: { environmentId, run },
    nodes,
  } = studio;
  const canRead = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const state = run.nodeStates[node.id];
  const gate = state?.gate;
  const command =
    node.command ??
    run.pendingActions.find(
      (action) => action.kind === "gate_command" && action.nodeId === node.id,
    );
  const log = gate ? (
    canRead ? (
      <GateLog
        key={gate.artifactId}
        gate={gate}
        environmentId={environmentId}
        teamId={run.teamId}
      />
    ) : (
      <span className="text-muted-foreground">{gt`Terminal permission required`}</span>
    )
  ) : null;
  return (
    <>
      {command && "executable" in command ? (
        <div dir="ltr">
          <ShellCommandBlock command={formatGateCommand(command)}>{log}</ShellCommandBlock>
        </div>
      ) : (
        log
      )}
      {node.onFailure && (
        <p className="text-muted-foreground">
          {gt`Rework`}{" "}
          <span className="tabular-nums">
            {state?.reworkCount ?? 0}/{node.onFailure.maxReworks}
          </span>{" "}
          →{" "}
          {node.onFailure.rework
            .map((id) => nodes.find((n) => n.id === id)?.title ?? id)
            .join(", ")}
        </p>
      )}
    </>
  );
}
export function TeamConvergenceSpine({ studio }: { studio: Studio }) {
  const gt = useGT();
  const {
    nodes,
    controls: { run },
    ui,
  } = studio;
  const integration = run.integration;
  const gates = nodes.filter((node) => node.kind === "gate");
  const outcome = run.publishOutcome ?? integration?.publishOutcome;
  if (!integration && !gates.length && !outcome) return null;
  const conflict = run.status === "paused_conflict" || !!integration?.conflictedFiles.length;
  return (
    <div className="ms-2.5 space-y-2 border-s ps-4 pt-1">
      {integration && (
        <section className="space-y-2 rounded-xl border bg-card p-3">
          <h4 className="flex flex-wrap items-center gap-1.5 font-medium">
            <MergeIcon className="size-4 text-info-foreground" />
            {gt`Merge`}
            {conflict ? (
              <Badge variant="error">{gt`Merge conflict`}</Badge>
            ) : integration.integratedSha ? (
              <Badge variant="success">{gt`Merged`}</Badge>
            ) : null}
          </h4>
          {(integration.repositories?.length ? integration.repositories : [integration]).map(
            (repo) => (
              <div
                key={"root" in repo ? repo.root : repo.ref}
                className="flex flex-wrap items-center justify-between gap-1"
              >
                {"root" in repo && <code className="truncate">{repo.root}</code>}
                <RevisionPair {...repo} />
              </div>
            ),
          )}
        </section>
      )}
      {gates.map((node) => (
        <section
          id={"team-gate-" + run.teamId + "-" + node.id}
          key={node.id}
          className="space-y-2 rounded-xl border bg-card p-3"
        >
          <button
            type="button"
            {...nodeInteraction(studio, node.id)}
            className="flex w-full cursor-pointer items-center gap-1.5 text-start font-medium hover:text-info-foreground aria-pressed:text-info-foreground"
          >
            <ShieldCheckIcon className="size-4 shrink-0" />
            <span className="me-auto truncate">{node.title}</span>
            <NodeStatus status={run.nodeStates[node.id]?.status ?? "pending"} />
          </button>
          {ui.selectedNodeId !== node.id && <GateDetails studio={studio} node={node} />}
        </section>
      ))}
      {outcome && (
        <div className="flex items-center gap-2 rounded-xl border bg-card p-3 font-medium">
          <PackageCheckIcon className="size-4" />
          {gt`Publish`}
          <span className="ms-auto">
            <PublishOutcome outcome={outcome} />
          </span>
        </div>
      )}
    </div>
  );
}
