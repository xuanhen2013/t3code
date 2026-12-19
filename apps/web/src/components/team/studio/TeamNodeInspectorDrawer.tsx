import { isTeamTerminal } from "@t3tools/client-runtime/team";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import { ArrowUpRightIcon, FileDiffIcon, HistoryIcon, TerminalIcon, XIcon } from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useDiffPanelStore } from "../../../diffPanelStore";
import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { exhaustedNodes } from "../teamControls";
import { Elapsed, ModelChip, NodeStatus, RoleIcon } from "../teamPresentation";
import { useTeamVisibility } from "../useTeamSnapshot";
import { GateDetails } from "./TeamConvergenceSpine";
import { DiffTotals, LiveCommand, useWorkerCheckout } from "./TeamWorkerActivity";
import type { Studio } from "./teamStudio";

const DiffPanel = lazy(() => import("../../DiffPanel"));

export function TeamNodeInspectorDrawer({ studio, nodeId }: { studio: Studio; nodeId: string }) {
  const { controls, ui, records, memory, nodes, providers } = studio;
  const { environmentId, run, onOpenWorker } = controls;
  const gt = useGT();
  const node = nodes.find((n) => n.id === nodeId);
  const current = run.nodeStates[nodeId];
  const attempt = records?.attempts.find(
    (row) => row.nodeId === nodeId && row.attempt === ui.selectedAttempt,
  );
  const historical = !node || (!!attempt && attempt.attempt !== current?.attempt);
  const state = attempt ?? current;
  const output = historical ? null : current?.output;
  const canRetry =
    controls.canOperate &&
    !historical &&
    run.status === "paused" &&
    (current?.status === "failed" || current?.status === "blocked") &&
    !exhaustedNodes(run).some((n) => n.id === nodeId);
  const child = state?.childThreadId;
  const checkout = useWorkerCheckout(controls, node?.kind === "agent" ? (child ?? null) : null);
  const [diffPath, setDiffPath] = useState<string | null>(null);
  const worker = child ? scopeThreadRef(environmentId, child) : null;
  const showDiff = !!diffPath && diffPath === checkout?.cwd;
  const { observe, visible } = useTeamVisibility();
  if (!node && !attempt) return null;
  const reads = node?.kind === "agent" ? (node.reads ?? []) : [];
  const entries = memory.filter((item) => item.producers.includes(nodeId));
  return (
    <aside
      aria-label={gt`Node details`}
      className={cn(
        "flex min-h-0 shrink-0 flex-col border-t bg-card shadow-sm",
        showDiff && worker ? "h-[48%] min-h-72" : "max-h-[48%]",
      )}
    >
      <header className="flex items-center gap-2 border-b px-3 py-2">
        {historical ? (
          <HistoryIcon className="size-4" />
        ) : node?.kind === "agent" ? (
          <RoleIcon id={node.capability} />
        ) : (
          <TerminalIcon className="size-4" />
        )}
        <h4 className="me-auto truncate font-semibold">{node?.title ?? nodeId}</h4>
        {state && <NodeStatus status={state.status} />}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Close details`}
          onClick={() => ui.select(null)}
        >
          <XIcon />
        </Button>
      </header>
      {showDiff && worker ? (
        <div className="min-h-0 flex-1 overflow-hidden">
          <Suspense fallback={gt`Loading…`}>
            <DiffPanel
              key={diffPath}
              mode="embedded"
              threadRef={worker}
              composerDraftTarget={worker}
              workspaceMutationId={null}
              visible
            />
          </Suspense>
        </div>
      ) : (
        <div className="min-h-0 space-y-2.5 overflow-y-auto overscroll-contain px-3 py-2.5 leading-relaxed wrap-anywhere">
          <div className="flex flex-wrap items-center gap-2 text-muted-foreground">
            {state?.resolvedModel && (
              <ModelChip selection={state.resolvedModel} providers={providers} />
            )}
            {state?.startedAt && (
              <Elapsed start={state.startedAt} end={state.completedAt ?? run.completedAt} />
            )}
            {attempt && (
              <Badge variant="outline">
                {gt`Attempt`} {attempt.attempt} · V{attempt.reqVersion}
              </Badge>
            )}
            {attempt?.diffStats && <DiffTotals {...attempt.diffStats} />}
            {checkout && <code className="break-all">{checkout.cwd}</code>}
          </div>
          {!historical && node?.kind === "agent" && (
            <p className="whitespace-pre-wrap text-muted-foreground">{node.task}</p>
          )}
          {!historical && node && node.dependsOn.length > 0 && (
            <p className="text-muted-foreground">
              {gt`Depends on`} ·{" "}
              {node.dependsOn.map((id) => nodes.find((n) => n.id === id)?.title ?? id).join(", ")}
            </p>
          )}
          {output?.summary && <p className="whitespace-pre-wrap">{output.summary}</p>}
          {attempt?.reason && (
            <p className="whitespace-pre-wrap text-warning-foreground">{attempt.reason}</p>
          )}
          {output?.risks?.length ? (
            <div className="rounded-md bg-warning/10 p-2 text-warning-foreground">
              <h5 className="font-medium">{gt`Risks`}</h5>
              <p className="whitespace-pre-wrap">{output.risks.join("\n")}</p>
            </div>
          ) : null}
          {output?.requestedChanges?.length ? (
            <div>
              <h5 className="font-medium">{gt`Requested changes`}</h5>
              <p className="whitespace-pre-wrap">{output.requestedChanges.join("\n")}</p>
            </div>
          ) : null}
          {!historical && reads.length > 0 && (
            <div className="flex flex-wrap items-center gap-1">
              <span className="me-1 font-medium text-info-foreground">{gt`Declared reads`}</span>
              {reads.map((key) => (
                <code key={key} className="rounded border bg-muted/40 px-1">
                  {key}
                </code>
              ))}
            </div>
          )}
          {!historical && entries.length > 0 && (
            <div className="space-y-1.5">
              <h5 className="font-medium text-success-foreground">{gt`Committed facts and artifacts`}</h5>
              {entries.map((item) => (
                <p key={item.key} className="whitespace-pre-wrap">
                  <code className="me-2 text-muted-foreground">{item.key}</code>
                  {item.value}
                </p>
              ))}
            </div>
          )}
          {node?.kind === "gate" && !historical && <GateDetails studio={studio} node={node} />}
          {canRetry && (
            <Button
              size="xs"
              variant="outline"
              onClick={() =>
                controls.onCommand({
                  type: "retry",
                  target: node?.kind === "gate" ? "gate" : "node",
                  nodeId,
                })
              }
            >{gt`Retry`}</Button>
          )}
          {!isTeamTerminal(run.status) && state?.status === "running" && child && (
            <div ref={observe} className="min-h-px">
              {visible && <LiveCommand environmentId={environmentId} threadId={child} />}
            </div>
          )}
        </div>
      )}
      {child && worker && (
        <footer className="flex flex-wrap items-center justify-end gap-2 border-t px-3 py-2">
          {checkout && (
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                if (showDiff) {
                  setDiffPath(null);
                  return;
                }
                const diff = useDiffPanelStore.getState();
                diff.selectGitRepository(worker, null);
                diff.selectGitScope(worker, "unstaged");
                setDiffPath(checkout.cwd);
              }}
            >
              <FileDiffIcon />
              {showDiff ? gt`Back to details` : gt`View changes`}
            </Button>
          )}
          <Button size="xs" onClick={() => onOpenWorker(child)}>
            {gt`Open worker thread`}
            <ArrowUpRightIcon />
          </Button>
        </footer>
      )}
    </aside>
  );
}
