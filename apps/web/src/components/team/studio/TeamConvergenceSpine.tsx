import { Button } from "../../ui/button";
import type { useWorkbench } from "../../workbench/useWorkbench";
import {
  AuthTerminalOperateScope,
  AuthSourceControlWriteScope,
  type ScopedThreadRef,
  type WaveSummary,
  type WorkbenchControlInput,
  AuthTerminalReadScope,
  type TeamDagNode,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import { MergeIcon, PackageCheckIcon, ShieldCheckIcon } from "lucide-react";
import { useEnvironmentScope } from "../../../state/session";
import { ShellCommandBlock } from "../../chat/ShellCommandBlock";
import { Badge } from "../../ui/badge";
import { formatGateCommand, NodeStatus, PublishOutcome } from "./BuildStatus";
import { GateLog } from "./GateLog";
import { nodeInteraction, type Studio } from "./teamStudio";
import { RevisionPair } from "./BuildStatus";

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
        threadId={run.parentThreadId}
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

export function BuildConvergence({
  thread,
  editor,
  wave,
  onInspect,
}: {
  thread: ScopedThreadRef;
  editor: ReturnType<typeof useWorkbench>;
  wave: WaveSummary;
  onInspect: (tab: "diff" | "audit" | "gate") => void;
}) {
  const gt = useGT();
  const canRun = useEnvironmentScope(thread.environmentId, AuthTerminalOperateScope);
  const canMerge = useEnvironmentScope(thread.environmentId, AuthSourceControlWriteScope);
  const build = wave.build!;
  const { gate, audit, conflict } = build;
  const candidate = build.candidates.find((c) => c.id === build.candidateId);
  const repo = candidate?.repositories[0];
  const action = editor.snapshot?.actions.find((a) => a.waveId === wave.id);
  const resolve = (decision: "accept" | "reject") =>
    action && void editor.change({ resolve: { ...action, decision } });
  const control = (command: WorkbenchControlInput["command"]) =>
    void editor.change({ control: { waveId: wave.id, expectedRevision: wave.revision, command } });
  const disabled = editor.pending || !editor.canControl;
  const cannotApprove =
    editor.pending ||
    (action?.kind === "execute_gate" && !canRun) ||
    (action?.kind === "publish_checkout" && !canMerge);
  const retryMerge =
    wave.publishOutcome === "patch_kept" || wave.waitReasons.includes("parent_busy");
  return (
    <section className="space-y-2 rounded-xl border bg-muted/20 p-3 text-xs wrap-anywhere">
      <div className="flex flex-wrap items-center gap-1.5 font-medium">
        <MergeIcon className="size-3.5 shrink-0" />
        <span className="me-auto">
          {build.slices.length > 1 ? gt`Combined changes` : gt`Changes`}
        </span>
        {repo && (
          <Button variant="ghost-muted" size="xs" onClick={() => onInspect("diff")}>
            <RevisionPair baseHeadSha={repo.baseSha} integratedSha={repo.sealedSha} />
          </Button>
        )}
      </div>
      {conflict && (
        <div className="space-y-2 border-s-2 border-warning ps-2">
          <strong>{gt`Merge conflict`}</strong>
          <code className="block select-text">{conflict.worktreePath}</code>
          {conflict.files.map((file) => (
            <code className="block" key={file}>
              {file}
            </code>
          ))}
          {wave.status === "waiting" && (
            <div className="flex flex-wrap gap-1">
              <Button
                size="xs"
                disabled={disabled}
                onClick={() => control("resolve_conflict")}
              >{gt`Auto-fix conflicts`}</Button>
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => control("check_resolution")}
              >{gt`Check resolution`}</Button>
            </div>
          )}
        </div>
      )}
      {gate.sha && (
        <ShellCommandBlock
          command={formatGateCommand(gate.command)}
          status={
            gate.status === "passed" ? (
              <ShieldCheckIcon className="size-3.5 text-success-foreground" />
            ) : null
          }
        >
          <div className="space-y-1 px-3 py-2 text-2xs text-muted-foreground">
            <code className="block select-text">{gate.cwd}</code>
            {gate.artifactId && (
              <Button
                variant="ghost-muted"
                size="xs"
                onClick={() => onInspect("gate")}
              >{gt`Gate log`}</Button>
            )}
            {gate.status === "unknown"
              ? gt`Gate interrupted. Approve a new run to retry.`
              : gate.exitCode !== undefined
                ? gt`Exit code ${{ code: gate.exitCode }}`
                : null}
          </div>
        </ShellCommandBlock>
      )}
      {(audit || build.fixRound > 0) && (
        <p className="text-muted-foreground">
          {gt`Audit`}
          {build.fixRound > 0 && (
            <> · {gt`Rework ${{ round: build.fixRound }}/${{ max: build.maxAutoFixRounds }}`}</>
          )}
        </p>
      )}
      {audit && (
        <button
          type="button"
          onClick={() => onInspect("audit")}
          className="flex w-full cursor-pointer flex-wrap items-center gap-1.5 text-start"
        >
          <ShieldCheckIcon className="size-3.5" />
          {build.challenge.model} ·{" "}
          {audit.blocking
            ? gt`${{ count: audit.blocking }} unresolved P0/P1`
            : gt`No blocking findings`}
        </button>
      )}
      {build.error && (
        <p role="alert" className="text-destructive-foreground">
          {build.error}
        </p>
      )}
      {wave.waitReasons.includes("input_changed") && <p>{gt`Spec changed`}</p>}
      {wave.waitReasons.includes("parent_busy") && (
        <p>{gt`Another conversation is using this checkout.`}</p>
      )}
      {wave.publishOutcome === "patch_kept" && (
        <p>{gt`Patch kept. Review your local changes before merging.`}</p>
      )}
      {wave.publishOutcome === "published" && (
        <span className="text-success-foreground">{gt`Merged`}</span>
      )}
      {build.cleanupPending?.length ? (
        <details>
          <summary className="cursor-pointer">{gt`Cleanup pending`}</summary>
          {build.cleanupPending.map((path) => (
            <code className="block select-text" key={path}>
              {path}
            </code>
          ))}
          <Button
            size="xs"
            disabled={disabled}
            variant="outline"
            onClick={() => control("cleanup")}
          >{gt`Retry`}</Button>
        </details>
      ) : null}
      <div className="flex flex-wrap items-center gap-1.5">
        {action && action.kind !== "request_capability" && editor.canResolve && (
          <>
            <Button size="xs" disabled={cannotApprove} onClick={() => resolve("accept")}>
              {action.kind === "execute_gate"
                ? gt`Approve gate`
                : action.kind === "publish_checkout"
                  ? gt`Merge into current workspace`
                  : gt`Continue with unresolved findings`}
            </Button>
            <Button
              size="xs"
              variant="ghost-muted"
              disabled={cannotApprove}
              onClick={() => resolve("reject")}
            >{gt`Reject`}</Button>
          </>
        )}
        {!action && wave.status === "waiting" && !conflict && (
          <Button size="xs" variant="outline" disabled={disabled} onClick={() => control("retry")}>
            {retryMerge ? gt`Retry merge` : gt`Retry`}
          </Button>
        )}
        {!action && !wave.completedAt && (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={disabled}
            onClick={() => control("cancel")}
          >{gt`Cancel`}</Button>
        )}
      </div>
    </section>
  );
}
