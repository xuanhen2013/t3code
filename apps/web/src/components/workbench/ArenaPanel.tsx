import { useAtomValue } from "@effect/atom-react";
import {
  AuthFilesystemReadScope,
  AuthSourceControlWriteScope,
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type ArenaState,
  type ScopedThreadRef,
  type WaveSummary,
  type WorkbenchControlInput,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  Columns2Icon,
  FileDiffIcon,
  RotateCcwIcon,
  ShieldCheckIcon,
  TerminalIcon,
  TrophyIcon,
  XIcon,
} from "lucide-react";
import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { isEditableFocused } from "../../lib/editableFocus";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { cn } from "../../lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { ModelChip, formatGateCommand } from "../team/studio/BuildStatus";
import { GateLog } from "../team/studio/GateLog";
import { Artifact } from "../team/studio/TeamNodeInspectorDrawer";
import { DiffTotals } from "../team/studio/TeamWorkerActivity";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type { useWorkbench } from "./useWorkbench";

const DiffPanel = lazy(() => import("../DiffPanel"));
type Entry = ArenaState["participants"][number];
interface Props {
  thread: ScopedThreadRef;
  wave: WaveSummary;
  editor: ReturnType<typeof useWorkbench>;
}
function CandidateLabel({
  entry,
  index,
  wave,
  editor,
  thread,
}: Props & { entry: Entry; index: number }) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(thread.environmentId));
  const arena = wave.arena!;
  const stats = arena.candidates.find((c) => c.id === entry.candidateId)?.diffStats;
  const attempt = editor.snapshot?.attempts.findLast(
    (a) => a.waveId === wave.id && a.slotId === entry.slotId,
  );
  const winner = !!entry.candidateId && entry.candidateId === arena.winnerId;
  const passed = entry.gate.status === "passed";
  const failed = attempt?.status === "failed" || entry.gate.status === "failed";
  const label = passed
    ? gt`Passed`
    : entry.gate.status === "unknown"
      ? gt`Unknown`
      : failed
        ? gt`Failed`
        : attempt?.status === "cancelled" || wave.status === "cancelled"
          ? gt`Cancelled`
          : attempt?.status === "stale" || wave.waitReasons.includes("input_changed")
            ? gt`Spec changed`
            : entry.gate.status === "approval"
              ? gt`Approve gate`
              : attempt?.status === "queued"
                ? gt`Pending`
                : gt`Running`;
  return (
    <span
      className={cn(
        "flex w-full min-w-0 flex-col items-start gap-1 border-s-2 px-2 py-1.5 text-xs",
        passed
          ? "border-success"
          : failed
            ? "border-destructive"
            : entry.gate.status === "approval"
              ? "border-warning"
              : "border-info",
      )}
    >
      <span className="flex w-full min-w-0 items-center gap-1">
        <span className="text-2xs tabular-nums text-muted-foreground">{index + 1}</span>
        <ModelChip providers={config?.providers ?? []} selection={entry.model} iconOnly />
        <span className="min-w-0 truncate font-medium">{entry.model.model}</span>
        {winner && <TrophyIcon className="ms-auto size-3.5 shrink-0 text-success-foreground" />}
      </span>
      <span className="flex h-5 w-full min-w-0 items-center gap-1">
        {stats && <DiffTotals {...stats} />}
        <span
          className={cn(
            "inline-flex min-w-0 items-center gap-0.5 truncate text-2xs text-muted-foreground",
            passed && "text-success-foreground",
            failed && "text-destructive-foreground",
          )}
          aria-label={label}
        >
          {passed ? (
            <ShieldCheckIcon className="size-3.5 shrink-0" />
          ) : failed ? (
            <XIcon className="size-3.5 shrink-0" />
          ) : null}
          <span className="truncate">{label}</span>
        </span>
      </span>
    </span>
  );
}

function CandidateColumn({
  thread,
  wave,
  editor,
  entry,
  index,
  parallel,
  visible,
  log,
  setLog,
}: Props & {
  entry: Entry;
  index: number;
  parallel: boolean;
  visible: boolean;
  log: boolean;
  setLog: (value: boolean) => void;
}) {
  const gt = useGT();
  const canRead = useEnvironmentScope(thread.environmentId, AuthFilesystemReadScope);
  const canReadLog = useEnvironmentScope(thread.environmentId, AuthTerminalReadScope);
  const canRun = useEnvironmentScope(thread.environmentId, AuthTerminalOperateScope);
  const canMerge = useEnvironmentScope(thread.environmentId, AuthSourceControlWriteScope);
  const { snapshot, pending } = editor;
  const arena = wave.arena!;
  const { gate, slotId } = entry;
  const candidate = arena.candidates.find((c) => c.id === entry.candidateId);
  const repo = candidate?.repositories[0];
  const attempt = snapshot?.attempts.findLast((a) => a.waveId === wave.id && a.slotId === slotId);
  const gateAttempt =
    candidate &&
    snapshot?.attempts.findLast(
      (a) => a.waveId === wave.id && a.stage === "gate" && a.candidateId === candidate.id,
    );
  const child = attempt?.childThreadId;
  const action =
    candidate &&
    snapshot?.actions.find((a) => a.waveId === wave.id && a.candidateId === candidate.id);
  const approval = action?.kind === "execute_gate";
  const chosen = !!candidate && candidate.id === arena.winnerId;
  const retry =
    gate.status === "failed" ||
    gate.status === "unknown" ||
    attempt?.status === "failed" ||
    attempt?.status === "cancelled";
  const running =
    attempt?.status === "queued" ||
    attempt?.status === "running" ||
    gate.status === "running" ||
    gateAttempt?.status === "queued";
  const resolve = (decision: "accept" | "reject") =>
    action && void editor.change({ resolve: { ...action, decision } });
  const control = (command: "retry" | "cancel") =>
    void editor.change({
      control: { waveId: wave.id, expectedRevision: wave.revision, command, slotId },
    });
  const showLog = log && gate.artifactId;
  return (
    <div
      className={cn(
        "min-w-0 flex-col rounded-lg border bg-background",
        visible ? "flex" : "hidden",
      )}
    >
      {parallel && <CandidateLabel {...{ thread, wave, editor, entry, index }} />}
      <div className="flex h-11 items-center gap-1 px-2">
        <div className="me-auto flex min-w-0 items-center gap-0.5" role="tablist">
          <Button
            role="tab"
            aria-selected={!showLog}
            size="xs"
            variant={!showLog ? "outline" : "ghost-muted"}
            onClick={() => setLog(false)}
          >
            <FileDiffIcon />
            {gt`Diff`}
          </Button>
          <Button
            role="tab"
            aria-selected={!!showLog}
            size="xs"
            variant={showLog ? "outline" : "ghost-muted"}
            disabled={!gate.artifactId || !canReadLog}
            onClick={() => setLog(true)}
          >
            <TerminalIcon />
            {gt`Gate log`}
          </Button>
        </div>
        {child && (
          <Button
            variant="ghost-muted"
            size="xs"
            title={attempt.worktreePath}
            onClick={() => useRightPanelStore.getState().openThread(thread, child)}
          >
            {gt`Open worker thread`}
            <ArrowUpRightIcon />
          </Button>
        )}
      </div>
      <div className="flex h-11 min-w-0 items-center gap-2 border-b px-3 text-xs">
        <p className="max-h-10 min-w-0 overflow-y-auto select-text text-muted-foreground wrap-anywhere">
          {attempt?.error ??
            gateAttempt?.error ??
            entry.summary ??
            (repo ? gt`Changes` : gt`No changes yet`)}
        </p>
      </div>
      <div
        className={cn(
          "min-h-52 min-w-0 overflow-auto overscroll-contain",
          parallel ? "h-[48dvh]" : "h-[38dvh]",
        )}
      >
        {showLog ? (
          <GateLog
            key={showLog}
            {...thread}
            complete={gate.status !== "running"}
            gate={{
              artifactId: showLog,
              outputBytes: gate.outputBytes ?? 0,
              tailPreview: "",
              ...(gate.exitCode === undefined ? {} : { exitCode: gate.exitCode }),
            }}
          />
        ) : !canRead ? (
          <p className="p-3">{gt`File access required`}</p>
        ) : candidate?.patchArtifactId && repo ? (
          <Suspense fallback={gt`Loading…`}>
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
          </Suspense>
        ) : (
          <div className="grid h-full place-content-center text-muted-foreground">{gt`No changes yet`}</div>
        )}
      </div>
      {approval && (
        <div className="space-y-1 border-t bg-muted/30 px-3 py-2 text-2xs wrap-anywhere">
          <strong>{gt`CLI gate`}</strong>
          <code dir="ltr" className="block select-text whitespace-pre-wrap">
            {formatGateCommand(gate.command)}
          </code>
          <code dir="ltr" className="block select-text text-muted-foreground">
            {gate.cwd}
          </code>
          <code dir="ltr" className="block select-text">
            {gate.sha}
          </code>
        </div>
      )}
      <div className="mt-auto flex min-h-11 flex-wrap items-center gap-1.5 border-t px-2 py-1.5">
        {gate.exitCode !== undefined && (
          <span className="me-auto text-2xs text-muted-foreground">{gt`Exit code ${{ code: gate.exitCode }}`}</span>
        )}
        {action &&
          editor.canResolve &&
          (approval ? (
            <>
              <Button
                size="xs"
                variant="ghost-muted"
                disabled={pending}
                onClick={() => resolve("reject")}
              >{gt`Reject`}</Button>
              <Button size="xs" disabled={pending || !canRun} onClick={() => resolve("accept")}>
                <ShieldCheckIcon />
                {gt`Approve gate`}
              </Button>
            </>
          ) : (
            <Button size="xs" disabled={pending || !canMerge} onClick={() => resolve("accept")}>
              <TrophyIcon />
              {arena.frozenInputSha && arena.frozenInputSha !== arena.baseSha
                ? gt`Choose and keep patch`
                : action.kind === "publish_checkout"
                  ? gt`Retry merge`
                  : gt`Choose and merge`}
            </Button>
          ))}
        {chosen && !action && (
          <span className="flex items-center gap-1 font-medium text-success-foreground">
            <CheckIcon className="size-3.5" />
            {candidate?.id === arena.publishedId ? gt`Merged` : gt`Selected`}
          </span>
        )}
        {!arena.winnerId &&
          !wave.completedAt &&
          !wave.waitReasons.includes("input_changed") &&
          editor.canControl &&
          (running || retry) && (
            <Button
              size="xs"
              variant="outline"
              disabled={pending}
              onClick={() => control(running ? "cancel" : "retry")}
            >
              {running ? gt`Cancel` : gt`Retry`}
            </Button>
          )}
      </div>
    </div>
  );
}

export function ArenaPanel({ thread, wave, editor }: Props) {
  const gt = useGT();
  const view = useOwnerWindow();
  const root = useRef<HTMLElement>(null);
  const arena = wave.arena!;
  const participants = arena.participants;
  const [selection, setSelection] = useState<number | null>(null);
  const [logs, setLogs] = useState<Record<string, boolean>>({});
  const selected =
    selection ??
    Math.max(
      0,
      participants.findIndex((p) => p.candidateId && p.candidateId === arena.winnerId),
    );
  const maximized = useRightPanelStore(
    (s) => selectThreadRightPanelState(s.byThreadKey, thread).maximized,
  );
  const narrow = useMediaQuery("max-sm");
  const parallel = !!maximized && !narrow;
  const published = arena.candidates.find((c) => c.id === arena.publishedId);
  const blocked = wave.publishOutcome === "patch_kept" || wave.waitReasons.includes("parent_busy");
  const hasOther = participants.some(
    (p) => p.candidateId !== (arena.publishedId ?? arena.winnerId) && p.gate.status === "passed",
  );
  const choosing = wave.waitReasons.includes("user_decision");
  const changed = wave.waitReasons.includes("input_changed");
  const control = (command: WorkbenchControlInput["command"]) =>
    void editor.change({ control: { waveId: wave.id, expectedRevision: wave.revision, command } });
  const props = { thread, wave, editor };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- only the visible comparison in this window owns the number shortcuts
  useEffect(() => {
    if (parallel) return;
    const onKey = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        event.isComposing ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.shiftKey ||
        !/^[123]$/.test(event.key) ||
        isEditableFocused(event.target) ||
        isEditableFocused(view.document.activeElement)
      )
        return;
      const el = root.current;
      if (
        !el ||
        !el.getClientRects().length ||
        el.closest("[inert],[aria-hidden=true]") ||
        view.document.hidden
      )
        return;
      const rect = el.getBoundingClientRect();
      if (
        rect.bottom <= 0 ||
        rect.top >= view.innerHeight ||
        rect.left >= view.innerWidth ||
        rect.right <= 0
      )
        return;
      const index = Number(event.key) - 1;
      if (index < participants.length) {
        event.preventDefault();
        setSelection(index);
      }
    };
    view.addEventListener("keydown", onKey);
    return () => view.removeEventListener("keydown", onKey);
  }, [parallel, participants.length, view]);
  return (
    <section ref={root} className="min-w-0 space-y-2 border-b p-2.5 text-xs" aria-label={gt`Arena`}>
      <header className="flex min-h-7 min-w-0 items-center gap-1.5">
        <TrophyIcon className="size-4 shrink-0 text-warning-foreground" />
        <h3 className="shrink-0 font-semibold">{gt`Arena`}</h3>
        <SharedTooltipTrigger
          label={wave.intent}
          render={<span className="me-auto min-w-0 truncate text-muted-foreground" />}
        >
          {wave.intent}
        </SharedTooltipTrigger>
        {!narrow && (
          <Button
            size="xs"
            variant="ghost-muted"
            onClick={() => useRightPanelStore.getState().setMaximized(thread, !parallel)}
          >
            <Columns2Icon />
            {parallel ? gt`Restore` : gt`Open comparison`}
          </Button>
        )}
      </header>
      {wave.diversityUnverified && (
        <p className="text-muted-foreground">{gt`Model diversity is unverified.`}</p>
      )}
      {published && (
        <div className="flex flex-wrap items-center gap-1.5 rounded-md bg-success/5 px-2 py-1.5">
          <CheckIcon className="size-3.5 text-success-foreground" />
          {gt`Merged`}
          <SharedTooltipTrigger
            label={published.repositories[0]!.sealedSha}
            render={<code className="me-auto select-text" />}
          >
            {published.repositories[0]!.sealedSha.slice(0, 10)}
          </SharedTooltipTrigger>
          {hasOther && !choosing && wave.status !== "running" && (
            <Button
              size="xs"
              variant="outline"
              disabled={editor.pending || !editor.canControl}
              onClick={() => control("rechoose")}
            >
              <RotateCcwIcon />
              {gt`Choose another candidate`}
            </Button>
          )}
        </div>
      )}
      {choosing && published && (
        <p className="border-s-2 border-warning ps-2">{gt`Choosing another version replaces the previous merge on a clean checkout.`}</p>
      )}
      {!parallel && (
        <div role="tablist" className="grid grid-flow-col auto-cols-fr gap-1">
          {participants.map((entry, index) => (
            <button
              key={entry.slotId}
              type="button"
              role="tab"
              aria-selected={selected === index}
              aria-keyshortcuts={String(index + 1)}
              onClick={() => setSelection(index)}
              className="min-w-0 cursor-pointer overflow-hidden rounded-md border border-transparent text-start hover:bg-muted/70 aria-selected:border-border aria-selected:bg-muted/70"
            >
              <CandidateLabel {...props} entry={entry} index={index} />
            </button>
          ))}
        </div>
      )}
      <div
        className={cn(
          "grid min-w-0 gap-2",
          parallel ? (participants.length === 2 ? "grid-cols-2" : "grid-cols-3") : "grid-cols-1",
        )}
      >
        {participants.map((entry, index) => (
          <CandidateColumn
            key={entry.slotId}
            {...props}
            entry={entry}
            index={index}
            visible={parallel || selected === index}
            log={!!logs[entry.slotId]}
            setLog={(value) => setLogs((old) => ({ ...old, [entry.slotId]: value }))}
            parallel={parallel}
          />
        ))}
      </div>
      {arena.error && (
        <p role="alert" className="text-destructive-foreground wrap-anywhere">
          {arena.error}
        </p>
      )}
      {changed && <p>{gt`Spec changed`}</p>}
      {blocked && (
        <div className="flex flex-wrap items-center gap-1.5 border-s-2 border-warning ps-2">
          <span className="me-auto">
            {wave.waitReasons.includes("parent_busy")
              ? gt`Another conversation is using this checkout.`
              : arena.frozenInputSha && arena.frozenInputSha !== arena.baseSha
                ? gt`Uncommitted input. Only the candidate patch was kept.`
                : gt`Checkout changed. Review the candidate patch.`}
          </span>
          <Button
            size="xs"
            variant="outline"
            onClick={() => {
              const index = participants.findIndex((p) => p.candidateId === arena.winnerId);
              if (index < 0) return;
              setSelection(index);
              setLogs((old) => ({ ...old, [participants[index]!.slotId]: false }));
            }}
          >{gt`View changes`}</Button>
          {(!arena.frozenInputSha || arena.frozenInputSha === arena.baseSha) &&
            !changed &&
            !choosing &&
            wave.status === "waiting" &&
            !wave.waitReasons.includes("approval") && (
              <Button
                size="xs"
                disabled={!editor.canControl || editor.pending}
                onClick={() => control("retry")}
              >{gt`Retry merge`}</Button>
            )}
          {!published &&
            hasOther &&
            !changed &&
            !choosing &&
            !wave.waitReasons.includes("approval") && (
              <Button
                size="xs"
                variant="outline"
                disabled={!editor.canControl || editor.pending}
                onClick={() => control("rechoose")}
              >{gt`Choose another candidate`}</Button>
            )}
        </div>
      )}
      {arena.cleanupPending?.length ? (
        <details className="border-s-2 border-warning ps-2">
          <summary className="cursor-pointer">
            {gt`Cleanup pending`} · {arena.cleanupPending.length}
          </summary>
          {arena.cleanupPending.map((path) => (
            <code key={path} className="block select-text wrap-anywhere">
              {path}
            </code>
          ))}
          <Button
            size="xs"
            variant="outline"
            disabled={!editor.canControl || editor.pending}
            onClick={() => control("cleanup")}
          >{gt`Retry`}</Button>
        </details>
      ) : null}
      {!wave.completedAt && editor.canControl && (!arena.winnerId || wave.status === "waiting") && (
        <Button
          size="xs"
          variant="ghost-muted"
          disabled={editor.pending}
          onClick={() => control("cancel")}
        >
          {published ? gt`Keep current version` : gt`Cancel Arena`}
        </Button>
      )}
    </section>
  );
}
