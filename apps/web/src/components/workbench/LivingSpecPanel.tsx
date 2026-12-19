import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import type {
  ScopedThreadRef,
  SpecBlock,
  SpecContent,
  SpecProposal,
  WorkbenchGetResult,
  WorkbenchPatchSpecInput,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  CopyIcon,
  LandmarkIcon,
  LockIcon,
  LockOpenIcon,
  PlusIcon,
  ScaleIcon,
  TargetIcon,
  TrophyIcon,
  Trash2Icon,
  XIcon,
  ZapIcon,
} from "lucide-react";
import { useState } from "react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useMediaQuery } from "../../hooks/useMediaQuery";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useOwnerWindow } from "../../lib/ownerWindow";
import { newMessageId } from "../../lib/utils";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Textarea } from "../ui/textarea";
import { EvidencePins } from "./EvidencePins";
import { useWorkbench } from "./useWorkbench";
import { armBuild, specSlices } from "./BuildLaunch";
import { BuildStudio } from "./BuildStudio";
import { showWave } from "./waveNavigation";

type Editor = ReturnType<typeof useWorkbench>;
type Editable = Extract<SpecBlock, { kind: "goal" | "slice" }>;
function label(value: SpecContent) {
  switch (value.kind) {
    case "goal":
      return value.content;
    case "slice":
      return value.content.title;
    case "decision":
      return value.content.conclusion;
    case "evidence":
      return value.content.claim;
  }
}
function sourceModel(
  snapshot: WorkbenchGetResult | null,
  block: Extract<SpecBlock, { kind: "decision" }>,
) {
  const ref = block.content.sourceRef;
  return ref ? snapshot?.attempts.find((a) => a.resultRef === ref)?.model?.model : null;
}

function Proposal({ proposal, editor }: { proposal: SpecProposal; editor: Editor }) {
  const gt = useGT();
  const action = editor.snapshot?.actions.find(
    (a) => a.kind === "accept_spec_patch" && a.proposalId === proposal.proposalId,
  );
  const value = proposal.proposedContent;
  return (
    <div className="my-1 space-y-1 border-s-2 border-info bg-info/5 px-2.5 py-2 text-xs wrap-anywhere">
      <p className="font-medium">{label(value)}</p>
      {value.kind === "slice" && <p>{value.content.task}</p>}
      {value.kind === "decision" && <p>{value.content.rationale}</p>}
      <p className="text-muted-foreground">{proposal.rationale}</p>
      {action && editor.canResolve && (
        <div className="flex gap-1">
          <Button
            size="xs"
            variant="outline"
            disabled={editor.pending}
            onClick={() => void editor.change({ resolve: { ...action, decision: "accept" } })}
          >
            <CheckIcon />
            {gt`Accept`}
          </Button>
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={editor.pending}
            onClick={() => void editor.change({ resolve: { ...action, decision: "reject" } })}
          >
            <XIcon />
            {gt`Reject`}
          </Button>
        </div>
      )}
    </div>
  );
}

function BlockActions({
  block,
  editor,
  onDelete,
}: {
  block: SpecBlock;
  editor: Editor;
  onDelete?: () => void;
}) {
  const gt = useGT();
  const { blockId, blockVersion: expectedBlockVersion, lockedByHuman } = block;
  return (
    <div className="flex shrink-0 items-center">
      <Button
        size="icon-xs"
        variant="ghost-muted"
        aria-label={lockedByHuman ? gt`Unlock` : gt`Lock`}
        disabled={editor.pending || !editor.canEdit}
        onClick={() =>
          void editor.change({
            patch: { blockId, expectedBlockVersion, lockedByHuman: !lockedByHuman },
          })
        }
      >
        {lockedByHuman ? <LockIcon className="text-info-foreground" /> : <LockOpenIcon />}
      </Button>
      {editor.canStart && (
        <SharedTooltipTrigger
          label={gt`Challenge again`}
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt`Challenge again`}
              disabled={editor.pending}
              onClick={() =>
                void editor.change({
                  start: {
                    kind: "council",
                    intent: gt`Challenge this spec block and identify risks, alternatives and missing evidence.`,
                    target: { kind: "block", blockId },
                  },
                })
              }
            />
          }
        >
          <LandmarkIcon />
        </SharedTooltipTrigger>
      )}
      {onDelete && editor.canEdit && (
        <Button
          size="icon-xs"
          variant="ghost-destructive"
          aria-label={gt`Delete`}
          disabled={editor.pending}
          onClick={onDelete}
        >
          <Trash2Icon />
        </Button>
      )}
    </div>
  );
}

type Draft = {
  kind: "title" | "goal" | "slice";
  text: string;
  task: string;
  base?: Editable;
  originalTitle?: string;
  conflict?: SpecBlock | null;
};
function InlineEditor({
  draft,
  setDraft,
  title,
  editor,
  finish,
}: {
  draft: Draft;
  setDraft: (next: Draft) => void;
  title: string;
  editor: Editor;
  finish: () => void;
}) {
  const gt = useGT();

  const { kind, text, task, conflict } = draft;
  const save = async (override = false) => {
    if (!text.trim() || editor.pending) return;
    const base = override ? conflict : draft.base;
    const value =
      kind === "slice"
        ? ({
            kind,
            content: {
              ...(base?.kind === "slice" ? base.content : { dependsOn: [] }),
              title: text.trim(),
              task: task.trim() || text.trim(),
            },
          } as const)
        : { kind: "goal" as const, content: text.trim() };
    const patch: WorkbenchPatchSpecInput["patch"] =
      kind === "title"
        ? {
            kind: "rename",
            title: text.trim(),
            expectedTitle: override ? title : (draft.originalTitle ?? title),
          }
        : {
            blockId: base?.blockId ?? newMessageId(),
            expectedBlockVersion: base?.blockVersion ?? 0,
            value,
          };
    const result = await editor.change({ patch });
    if (result.ok) {
      finish();
      return;
    }
    setDraft({
      ...draft,
      ...(result.conflict ? { conflict: result.conflict.conflict?.current ?? null } : {}),
    });
  };
  return (
    <form
      className="min-w-0 flex-1 space-y-1 rounded-md bg-muted/40 p-1 text-xs"
      onSubmit={(e) => {
        e.preventDefault();
        if (conflict === undefined) void save();
      }}
      onKeyDown={(e) => {
        if (e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          finish();
        }
      }}
    >
      <div className="flex items-center gap-1">
        <div className="min-w-0 flex-1">
          <Input
            size="compact"
            unstyled
            nativeInput
            autoFocus
            disabled={editor.pending}
            maxLength={kind === "slice" ? 256 : 8192}
            aria-label={
              kind === "title" ? gt`Spec title` : kind === "goal" ? gt`Goal` : gt`Slice title`
            }
            value={text}
            onChange={(e) => setDraft({ ...draft, text: e.target.value })}
          />
        </div>
        <Button
          type="submit"
          size="icon-xs"
          variant="ghost"
          disabled={editor.pending || !text.trim() || conflict !== undefined}
          aria-label={gt`Save`}
        >
          <CheckIcon />
        </Button>
        <Button
          type="button"
          size="icon-xs"
          variant="ghost-muted"
          disabled={editor.pending}
          aria-label={gt`Cancel`}
          onClick={finish}
        >
          <XIcon />
        </Button>
      </div>
      {kind === "slice" && (
        <Textarea
          rows={1}
          size="sm"
          aria-label={gt`Task`}
          placeholder={gt`Task`}
          value={task}
          disabled={editor.pending}
          maxLength={8192}
          onChange={(e) => setDraft({ ...draft, task: e.target.value })}
        />
      )}
      {conflict !== undefined && (
        <div role="alert" className="space-y-1 border-s-2 border-warning p-2 wrap-anywhere">
          <p className="font-medium">{gt`This block has changed.`}</p>
          <p>
            {gt`Latest`} · {kind === "title" ? title : conflict ? label(conflict) : gt`Deleted`}
          </p>
          {conflict?.kind === "slice" && <p>{conflict.content.task}</p>}
          <p>
            {gt`Your draft`} · {text} {task}
          </p>
          <div className="flex flex-wrap gap-1">
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={editor.pending}
              onClick={() => void save(true)}
            >{gt`Keep my draft`}</Button>
            <Button
              type="button"
              size="xs"
              variant="ghost"
              onClick={finish}
            >{gt`Use latest`}</Button>
          </div>
        </div>
      )}
    </form>
  );
}

function EditableSection({
  onBuild,
  onArena,
  kind,
  editor,
  blocks,
}: {
  onBuild?: () => void;
  onArena?: (intent: string, blockId: string) => void;
  kind: "slice" | "goal";
  editor: Editor;
  blocks: readonly SpecBlock[];
}) {
  const gt = useGT();
  const [editing, setEditing] = useState<Draft | null>(null);
  const entries = blocks.filter((block): block is Editable => block.kind === kind);
  const heading = kind === "goal" ? gt`Goals and guardrails` : gt`Pending slices`;
  const input = editing && (
    <InlineEditor
      key={editing.base?.blockId ?? kind}
      editor={editor}
      draft={editing}
      setDraft={setEditing}
      title=""
      finish={() => {
        editor.clearError();
        setEditing(null);
      }}
    />
  );
  return (
    <section className="space-y-1">
      <div className="flex items-center gap-1.5">
        {kind === "goal" ? (
          <TargetIcon className="size-3.5 text-muted-foreground" />
        ) : (
          <ZapIcon className="size-3.5 text-muted-foreground" />
        )}
        <h3 className="me-auto min-w-0 truncate font-medium">{heading}</h3>
        {editor.canStart && onBuild && entries.length > 0 && (
          <Button size="xs" onClick={onBuild}>
            <ZapIcon />
            {entries.length === 1
              ? gt`Build`
              : gt`Build ${{ count: entries.length }} slices in parallel`}
          </Button>
        )}
        {editor.canEdit && (
          <Button
            size="xs"
            variant="ghost-muted"
            disabled={!!editing}
            onClick={() => setEditing({ kind, text: "", task: "" })}
          >
            <PlusIcon />
            {gt`Add`}
          </Button>
        )}
      </div>
      {entries.map((block) => (
        <div key={block.blockId} className="group">
          {editing?.base?.blockId === block.blockId ? (
            input
          ) : (
            <div className="flex min-h-8 items-center gap-1 rounded-md hover:bg-muted/50">
              <SharedTooltipTrigger
                label={block.kind === "slice" ? block.content.task : block.content}
                render={
                  <button
                    type="button"
                    disabled={!editor.canEdit || !!editing}
                    className="min-w-0 flex-1 cursor-text truncate px-1.5 py-1 text-start text-xs disabled:cursor-default"
                    onClick={() =>
                      setEditing({
                        kind,
                        base: block,
                        text: label(block),
                        task: block.kind === "slice" ? block.content.task : "",
                      })
                    }
                  />
                }
              >
                {label(block)}
              </SharedTooltipTrigger>
              {editor.canStart && block.kind === "slice" && onArena && (
                <Button
                  variant="ghost-muted"
                  size="xs"
                  onClick={() => onArena(block.content.task, block.blockId)}
                >
                  <TrophyIcon />
                  {gt`Arena`}
                </Button>
              )}
              <BlockActions
                editor={editor}
                block={block}
                onDelete={() =>
                  void editor.change({
                    patch: {
                      kind: "delete",
                      blockId: block.blockId,
                      expectedBlockVersion: block.blockVersion,
                    },
                  })
                }
              />
            </div>
          )}
          {editor.snapshot?.proposals
            .filter((p) => p.blockId === block.blockId && p.status === "pending")
            .map((p) => (
              <Proposal key={p.proposalId} proposal={p} editor={editor} />
            ))}
        </div>
      ))}
      {!entries.some((b) => b.blockId === editing?.base?.blockId) && input}
    </section>
  );
}

export function LivingSpecPanel({
  environmentId,
  threadId,
  onClose,
}: ScopedThreadRef & { onClose: () => void }) {
  const gt = useGT();
  const view = useOwnerWindow();
  const narrow = useMediaQuery("max-sm");
  const thread = { environmentId, threadId };
  const editor = useWorkbench(thread);
  const { snapshot, canEdit, pending } = editor;
  const spec = snapshot?.spec;
  const title = spec?.title ?? "Living Spec";
  const displayTitle = title === "Living Spec" ? gt`Living Spec` : title;
  const blocks = spec?.blocks ?? [];
  const [rename, setRename] = useState<Draft | null>(null);
  const [copyError, setCopyError] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    onError: (e) => setCopyError(e.message),
  });
  const exportMarkdown = async () => {
    setCopyError(null);
    const result = await editor.change({ patch: { kind: "export_markdown" } });
    if (result.ok && result.value.markdown) copyToClipboard(result.value.markdown);
  };
  const slices = specSlices(blocks);
  const builds =
    snapshot?.waves.filter(
      (w) =>
        w.build ||
        (w.arena &&
          !snapshot.actions.some((a) => a.waveId === w.id && a.kind === "request_capability")),
    ) ?? [];
  const councils = snapshot?.waves.filter((w) => w.kind === "council") ?? [];
  return (
    <div className="flex h-full min-h-0 flex-col bg-background text-sm">
      <header className="flex min-h-11 items-center gap-1.5 border-b px-3 py-2">
        {rename ? (
          <InlineEditor
            editor={editor}
            draft={rename}
            setDraft={setRename}
            title={title}
            finish={() => {
              editor.clearError();
              setRename(null);
            }}
          />
        ) : (
          <SharedTooltipTrigger
            label={displayTitle}
            render={
              <button
                type="button"
                className="min-w-0 flex-1 cursor-text truncate text-start font-semibold"
                disabled={!canEdit}
                onClick={() =>
                  setRename({ kind: "title", text: displayTitle, task: "", originalTitle: title })
                }
              />
            }
          >
            {displayTitle}
          </SharedTooltipTrigger>
        )}
        <Badge variant="outline" size="sm">
          V{spec?.specRevision ?? 0}
        </Badge>
        <SharedTooltipTrigger
          label={gt`Copy Markdown`}
          render={
            <Button
              variant="ghost-muted"
              size="icon-xs"
              aria-label={gt`Copy Markdown`}
              disabled={!spec || pending || !canEdit}
              onClick={() => void exportMarkdown()}
            />
          }
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
        </SharedTooltipTrigger>
        <Button variant="ghost-muted" size="icon-xs" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      </header>
      {(copyError || editor.error) && (
        <p
          role="alert"
          className="border-s-2 border-warning bg-warning/5 px-3 py-1.5 text-xs wrap-anywhere"
        >
          {copyError ?? editor.error}
        </p>
      )}
      <BuildStudio thread={thread} editor={editor} waves={builds}>
        <div className="min-h-0 space-y-5 px-3 py-4">
          <EditableSection editor={editor} blocks={blocks} kind="goal" />
          <section className="space-y-2">
            <h3 className="flex items-center gap-1.5 font-medium">
              <ScaleIcon className="size-3.5 text-muted-foreground" />
              {gt`Locked decisions`}
            </h3>
            {blocks
              .filter((b) => b.kind === "decision")
              .map((block) => {
                const model = sourceModel(snapshot, block);
                return (
                  <div key={block.blockId} className="border-s-2 border-success/60 ps-2 text-xs">
                    <div className="flex items-start gap-1">
                      <details className="group min-w-0 flex-1 py-1">
                        <summary className="cursor-pointer truncate group-open:whitespace-normal">
                          {block.content.conclusion}
                        </summary>
                        <p className="mt-1 whitespace-pre-wrap text-muted-foreground wrap-anywhere">
                          {block.content.rationale}
                        </p>
                      </details>
                      {model && (
                        <SharedTooltipTrigger
                          label={model}
                          render={
                            <span className="max-w-24 truncate rounded bg-muted px-1.5 py-1 text-2xs" />
                          }
                        >
                          {model}
                        </SharedTooltipTrigger>
                      )}
                      <BlockActions editor={editor} block={block} />
                    </div>
                    {snapshot?.proposals
                      .filter((p) => p.blockId === block.blockId && p.status === "pending")
                      .map((p) => (
                        <Proposal key={p.proposalId} proposal={p} editor={editor} />
                      ))}
                  </div>
                );
              })}
            {councils.map((wave) => (
              <button
                key={wave.id}
                type="button"
                onClick={() => showWave(thread, wave.id, view)}
                className="flex w-full cursor-pointer items-center gap-1 rounded-md px-1.5 py-1 text-xs text-muted-foreground hover:bg-muted hover:text-foreground"
              >
                <LandmarkIcon className="size-3 shrink-0" />
                <span className="truncate">{wave.intent}</span>
                <ArrowUpRightIcon className="ms-auto size-3 shrink-0" />
              </button>
            ))}
          </section>
          <EvidencePins
            thread={thread}
            items={blocks.filter((b) => b.kind === "evidence").map((b) => b.content)}
          />
          <EditableSection
            editor={editor}
            blocks={blocks}
            kind="slice"
            onArena={(intent, blockId) => {
              useComposerDraftStore
                .getState()
                .setWaveDraft(thread, { kind: "arena", arena: { intent, blockId } });
              if (narrow) onClose();
            }}
            onBuild={() =>
              armBuild(thread, { fromSpec: true, slices, intent: displayTitle, execute: null })
            }
          />
        </div>
      </BuildStudio>
    </div>
  );
}
