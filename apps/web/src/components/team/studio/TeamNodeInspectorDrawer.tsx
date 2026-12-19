import {
  AuditFinding,
  AuthTerminalReadScope,
  AuthFilesystemReadScope,
  type AttemptSummary,
  type WaveSummary,
  type ScopedThreadRef,
  type ThreadId,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { useEffect } from "react";
import { useStableCallback } from "../../../hooks/useStableCallback";
import { useEnvironmentScope } from "../../../state/session";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { GateLog } from "./GateLog";
import { isTeamTerminal } from "./teamStudio";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { useGT } from "gt-react";
import {
  ShieldCheckIcon,
  ArrowUpRightIcon,
  FileDiffIcon,
  HistoryIcon,
  TerminalIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useState } from "react";
import { useDiffPanelStore } from "../../../diffPanelStore";
import { cn } from "../../../lib/utils";
import { Badge } from "../../ui/badge";
import { Button } from "../../ui/button";
import { Elapsed, ModelChip, NodeStatus, WorkerIcon } from "./BuildStatus";
import { useTeamVisibility } from "./BuildStatus";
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
    current.reworkCount <
      (node?.kind === "gate" ? (node.onFailure?.maxReworks ?? Infinity) : (node?.maxReworks ?? 2));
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
          <WorkerIcon />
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
              onClick={() => controls.onRetry(nodeId)}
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

const auditPage = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ findings: Schema.Array(AuditFinding) })),
);
export function Artifact({
  thread,
  artifactId,
  kind,
  render,
}: {
  thread: ScopedThreadRef;
  artifactId: string;
  kind: "candidate_diff" | "audit";
  render: (text: string) => React.ReactNode;
}) {
  const gt = useGT();
  const read = useStableCallback(
    useAtomCommand(serverEnvironment.workbench.readArtifact, { reportFailure: false }),
  );
  const [body, setBody] = useState<string | null>(null);
  const [error, setError] = useState(false);
  const { threadId, environmentId } = thread;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- abort the paged artifact read when the visible tab changes
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      let byteOffset = 0;
      const chunks: string[] = [];
      while (!controller.signal.aborted) {
        const result = await read(
          { environmentId, input: { threadId, artifactId, kind, byteOffset, byteLimit: 262144 } },
          { signal: controller.signal },
        );
        if (controller.signal.aborted) return;
        if (
          result._tag === "Failure" ||
          result.value.byteOffset !== byteOffset ||
          (!result.value.eof && result.value.nextByteOffset <= byteOffset)
        ) {
          setError(true);
          return;
        }
        chunks.push(result.value.text);
        if (result.value.eof) {
          setBody(chunks.join(""));
          return;
        }
        byteOffset = result.value.nextByteOffset;
      }
    };
    if (!error) void load();
    return () => controller.abort();
  }, [threadId, environmentId, artifactId, kind, read, error]);
  return error ? (
    <Button size="xs" variant="outline" onClick={() => setError(false)}>{gt`Retry`}</Button>
  ) : body === null ? (
    gt`Loading…`
  ) : (
    render(body)
  );
}

export function SliceInspectorDrawer({
  thread,
  attempt,
  wave,
  title,
  onClose,
  onOpen,
}: {
  thread: ScopedThreadRef;
  attempt: AttemptSummary | undefined;
  wave: WaveSummary;
  title: string;
  onClose: () => void;
  onOpen: (id: ThreadId) => void;
}) {
  const gt = useGT();
  const [tab, setTab] = useState<"diff" | "audit" | "gate">(
    attempt?.stage === "audit" ? "audit" : attempt?.stage === "gate" ? "gate" : "diff",
  );
  const canRead = useEnvironmentScope(thread.environmentId, AuthFilesystemReadScope);
  const canReadLog = useEnvironmentScope(thread.environmentId, AuthTerminalReadScope);
  const build = wave.build!;
  const { gate, audit } = build;
  const child = attempt?.childThreadId;
  const worker = child ? scopeThreadRef(thread.environmentId, child) : null;
  const reviewed = attempt?.stage === "audit" || attempt?.stage === "gate";
  const candidate = build.candidates.find((c) =>
    reviewed && attempt?.baseSha
      ? c.repositories.some((repo) => repo.sealedSha === attempt.baseSha)
      : c.id === (attempt?.candidateId ?? (attempt?.stage === "slice" ? null : build.candidateId)),
  );
  const repo = candidate?.repositories[0];
  const auditId = attempt?.stage === "audit" ? attempt.resultRef : audit?.artifactId;
  const logId =
    attempt?.stage === "gate" ? (attempt.resultRef ?? gate.artifactId) : gate.artifactId;
  return (
    <aside
      aria-label={gt`Slice details`}
      className="flex h-[48%] min-h-72 shrink-0 flex-col border-t bg-card text-xs shadow-sm"
    >
      <header className="flex items-center gap-1.5 px-3 pt-2">
        <h4 className="me-auto min-w-0 truncate font-semibold">{title}</h4>
        {child && (
          <Button size="xs" variant="ghost-muted" onClick={() => onOpen(child)}>
            {gt`Open child thread`}
            <ArrowUpRightIcon />
          </Button>
        )}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={gt`Close details`}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </header>
      <div role="tablist" className="flex shrink-0 gap-1 overflow-x-auto border-b px-2 py-1.5">
        {(["diff", "audit", "gate"] as const).map((key) => (
          <Button
            role="tab"
            key={key}
            size="xs"
            aria-selected={tab === key}
            variant={tab === key ? "outline" : "ghost-muted"}
            onClick={() => setTab(key)}
          >
            {key === "diff" ? (
              <>
                <FileDiffIcon />
                {gt`Diff`}
              </>
            ) : key === "audit" ? (
              <>
                <ShieldCheckIcon />
                {gt`Audit`}
              </>
            ) : (
              <>
                <TerminalIcon />
                {gt`Gate log`}
              </>
            )}
          </Button>
        ))}
      </div>
      {attempt?.error && (
        <p className="px-3 pt-1 text-warning-foreground wrap-anywhere">{attempt.error}</p>
      )}
      <div className="min-h-0 flex-1 overflow-auto overscroll-contain p-2">
        {tab === "diff" ? (
          <Suspense fallback={gt`Loading…`}>
            {!canRead ? (
              gt`File access required`
            ) : candidate?.patchArtifactId && repo ? (
              <Artifact
                key={candidate.patchArtifactId}
                thread={thread}
                kind="candidate_diff"
                artifactId={candidate.patchArtifactId}
                render={(patch) => (
                  <DiffPanel
                    mode="embedded"
                    patch={patch}
                    baseSha={repo.baseSha}
                    sealedSha={repo.sealedSha}
                  />
                )}
              />
            ) : worker && attempt?.worktreePath && attempt.status === "running" ? (
              <DiffPanel
                mode="embedded"
                threadRef={worker}
                composerDraftTarget={worker}
                workspaceMutationId={null}
                visible
              />
            ) : (
              gt`No changes yet`
            )}
          </Suspense>
        ) : tab === "audit" ? (
          <>
            <p className="mb-2 text-muted-foreground">{build.challenge.model}</p>
            {auditId ? (
              <Artifact
                thread={thread}
                key={auditId}
                kind="audit"
                artifactId={auditId}
                render={(text) => {
                  const decoded = auditPage(text);
                  if (decoded._tag === "None") return gt`Could not read audit findings.`;
                  return decoded.value.findings.length
                    ? decoded.value.findings.map((f) => (
                        <article
                          key={f.fingerprint}
                          className="mb-2 space-y-1 border-s-2 border-warning ps-2 wrap-anywhere"
                        >
                          <div className="flex gap-1.5">
                            <Badge variant={f.severity === "p2" ? "outline" : "warning"}>
                              {f.severity.toUpperCase()}
                            </Badge>
                            <strong>{f.title}</strong>
                          </div>
                          <code>
                            {f.file}
                            {f.line ? ":" + f.line : ""}
                          </code>
                          <p className="text-muted-foreground">{f.evidence}</p>
                          <p>{f.suggestion}</p>
                          <small>
                            {audit?.waived
                              ? gt`Accepted risk`
                              : auditId !== audit?.artifactId
                                ? gt`Previous review`
                                : gt`Open`}
                          </small>
                        </article>
                      ))
                    : gt`No blocking findings`;
                }}
              />
            ) : (
              gt`Pending`
            )}
          </>
        ) : !canReadLog ? (
          gt`Terminal permission required`
        ) : logId ? (
          <GateLog
            key={logId}
            complete={logId !== gate.artifactId || gate.status !== "running"}
            environmentId={thread.environmentId}
            threadId={thread.threadId}
            gate={{
              artifactId: logId,
              tailPreview: "",
              outputBytes: gate.outputBytes ?? 0,
              ...(gate.exitCode === undefined ? {} : { exitCode: gate.exitCode }),
            }}
          />
        ) : (
          gt`Pending`
        )}
      </div>
    </aside>
  );
}
