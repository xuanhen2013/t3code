import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import type {
  MemoryBlock,
  ThreadMemoryChange,
  ThreadMemorySnapshot,
} from "@t3tools/contracts/threadMemory";
import { setMarkdownTaskChecked } from "@t3tools/shared/markdownTaskEdits";
import * as DateTime from "effect/DateTime";
import { useGT } from "gt-react";
import {
  FileDiffIcon,
  FilePenLineIcon,
  ListPlusIcon,
  PlusIcon,
  NotebookPenIcon,
  Undo2Icon,
} from "lucide-react";
import { useRef, useState } from "react";
import { cn, randomUUID } from "~/lib/utils";
import ChatMarkdown from "../ChatMarkdown";
import { RelativeTime } from "../RelativeTime";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";

function markdown(blocks: readonly MemoryBlock[]) {
  return blocks.map((block) => block.text).join("\n\n");
}

function NoteChanges({ before, after }: { before: string; after: string }) {
  const previous = before.split("\n");
  const current = after.split("\n");
  let start = 0;
  let end = 0;
  while (start < previous.length && previous[start] === current[start]) start++;
  while (
    end < Math.min(previous.length, current.length) - start &&
    previous.at(-1 - end) === current.at(-1 - end)
  )
    end++;
  const removed = previous.slice(start, previous.length - end);
  const added = current.slice(start, current.length - end);
  return (
    <div className="mt-2 max-h-52 overflow-auto font-mono whitespace-pre-wrap wrap-anywhere">
      {removed.length ? (
        <pre className="bg-destructive/5 p-1 whitespace-pre-wrap">
          {removed.map((line) => `− ${line}`).join("\n")}
        </pre>
      ) : null}
      {added.length ? (
        <pre className="bg-success/5 p-1 whitespace-pre-wrap">
          {added.map((line) => `+ ${line}`).join("\n")}
        </pre>
      ) : null}
    </div>
  );
}

function NoteBlock({
  block,
  threadRef,
  cwd,
  latest,
  onCheck,
}: {
  block: MemoryBlock;
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  latest: boolean;
  onCheck: ((text: string) => void) | undefined;
}) {
  // Expand shorthand only for display, keeping checkbox offsets in the unmodified source.
  const links: { at: number; extra: number }[] = [];
  const text = block.text.replace(
    /^```[^\n]*\n[\s\S]*?^```.*$|`[^`\n]*`|\[([\p{L}\p{N}_./-]+:\d+)\](?!\()/gmu,
    (match, file: string | undefined, offset: number) => {
      if (!file) return match;
      const extra = `(${file})`;
      links.push({ at: offset, extra: extra.length });
      return match + extra;
    },
  );
  return (
    <section className={cn("min-w-0", latest && "border-s-2 border-info/70 ps-3")}>
      {latest ? (
        <div className="mb-1 flex min-w-0 items-center justify-end gap-1 text-2xs text-muted-foreground">
          <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
          <span className="truncate">@{block.author.replace(/^@+/, "")}</span> ·{" "}
          <RelativeTime timestamp={DateTime.formatIso(block.createdAt)} />
        </div>
      ) : null}
      <ChatMarkdown
        text={text}
        threadRef={threadRef}
        cwd={cwd}
        parseRawHtml={false}
        onTaskListChange={
          onCheck
            ? ({ markerOffset, checked }) => {
                let original = markerOffset;
                for (const { at, extra } of links) if (at < original) original -= extra;
                onCheck(setMarkdownTaskChecked(block.text, original, checked));
              }
            : undefined
        }
      />
    </section>
  );
}

interface EditorDraft {
  base: ThreadMemorySnapshot;
  text: string;
  height: number;
}

export function SharedNotesPanel({
  threadRef,
  cwd,
  snapshot,
  writable,
  update,
  active = true,
  editOnMount = false,
}: {
  threadRef: ScopedThreadRef;
  cwd: string | undefined;
  snapshot: ThreadMemorySnapshot;
  writable: boolean;
  update: (change: ThreadMemoryChange) => Promise<boolean>;
  active?: boolean;
  editOnMount?: boolean;
}) {
  const gt = useGT();
  const preview = useRef<HTMLDivElement>(null);
  const editor = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState<EditorDraft | null>(null);
  const [requested, setRequested] = useState(false);
  if (requested !== editOnMount) {
    setRequested(editOnMount);
    if (editOnMount && writable && !draft) {
      setDraft({ base: snapshot, text: markdown(snapshot.blocks), height: 180 });
    }
  }
  const [diff, setDiff] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  // Keep an unresolved edit in memory across tab switches, without rendering hidden Markdown.
  if (!active) return null;
  const { blocks, revision, canUndo } = snapshot;
  const last = blocks.at(-1);
  const newestAgent = blocks.findLast(
    (block) => block.authorDriverKind || block.sourceTaskId || block.author !== "user",
  );
  const conflict = draft && draft.base.revision !== revision;
  const start = () => {
    if (!writable || saving) return;
    setDiff(false);
    setFailed(false);
    setDraft({
      base: snapshot,
      text: markdown(blocks),
      height: preview.current?.clientHeight || 142,
    });
  };
  const write = async (change: ThreadMemoryChange) => {
    if (saving || !writable) return;
    setSaving(true);
    const ok = await update(change);
    setSaving(false);
    setFailed(!ok);
    if (ok) setDraft(null);
  };
  const save = () => {
    if (!draft || conflict || saving) return;
    if (draft.text === markdown(draft.base.blocks)) {
      setDraft(null);
      return;
    }
    const edit = { expectedRevision: draft.base.revision, requestId: randomUUID() };
    void write(
      draft.text.trim()
        ? { kind: "replace", text: draft.text, ...edit }
        : { kind: "clear", ...edit },
    );
  };
  const merge = () => {
    if (!draft) return;
    const base = draft.base.blocks;
    const appended = base.every(
      (b, index) => b.id === blocks[index]?.id && b.text === blocks[index]?.text,
    )
      ? blocks.slice(base.length)
      : blocks;
    setDraft({
      ...draft,
      base: snapshot,
      text: [draft.text, markdown(appended)].filter(Boolean).join("\n\n"),
    });
    setFailed(false);
    setDiff(false);
    editor.current?.focus();
  };
  const author =
    last && newestAgent === last
      ? `@${last.author.replace(/^@+/, "")}`
      : gt({ context: "notes author" })`You`;
  const mergeLabel = gt`Keep my draft and append changes`;
  const diffLabel = gt`View changes`;
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-auto scrollbar-gutter-both px-3 pb-4 text-sm">
      {failed && !conflict ? (
        <p
          role="alert"
          className="py-2 text-xs text-destructive"
        >{gt`Could not save shared notes. Try again.`}</p>
      ) : null}
      {draft && writable ? (
        <div className="flex min-h-0 flex-1 flex-col gap-2 pt-1">
          {conflict ? (
            <div className="@container/change shrink-0 rounded-md border border-info/25 bg-info/5 px-2 py-1 text-xs transition-[opacity,translate] duration-150 starting:-translate-y-1 starting:opacity-0 motion-reduce:transition-none">
              <div className="flex min-w-0 items-center gap-1">
                <div role="status" className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-info" />
                  <span className="truncate">{gt`${{ author }} just updated shared notes`}</span>
                </div>
                <SharedTooltipTrigger
                  label={mergeLabel}
                  render={
                    <Button size="xs" variant="outline" aria-label={mergeLabel} onClick={merge}>
                      <ListPlusIcon />
                      <span className="hidden max-w-60 truncate @[520px]/change:block">
                        {mergeLabel}
                      </span>
                    </Button>
                  }
                />
                <SharedTooltipTrigger
                  label={diffLabel}
                  render={
                    <Button
                      size="xs"
                      variant="ghost"
                      aria-label={diffLabel}
                      aria-expanded={diff}
                      onClick={() => setDiff(!diff)}
                    >
                      <FileDiffIcon />
                      <span className="hidden max-w-28 truncate @[600px]/change:block">
                        {diffLabel}
                      </span>
                    </Button>
                  }
                />
              </div>
              {diff ? (
                <NoteChanges before={markdown(draft.base.blocks)} after={markdown(blocks)} />
              ) : null}
            </div>
          ) : null}
          <Textarea
            autoFocus
            ref={editor}
            aria-label={gt`Shared Notes`}
            readOnly={saving}
            value={draft.text}
            style={{ height: draft.height, maxHeight: "none" }}
            onChange={(event) => setDraft({ ...draft, text: event.target.value })}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === "Escape") {
                event.stopPropagation();
                event.preventDefault();
                if (!saving) {
                  setDraft(null);
                  setFailed(false);
                }
              }
              if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
                event.preventDefault();
                event.stopPropagation();
                save();
              }
            }}
            onBlur={save}
          />
        </div>
      ) : (
        <>
          {last || (canUndo && writable) ? (
            <header className="mb-2 flex items-center gap-1 border-b border-border/60 py-1 text-xs">
              <div className="me-auto flex min-w-0 items-center gap-1 text-muted-foreground">
                {last ? (
                  <>
                    {last === newestAgent ? (
                      <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-success" />
                    ) : null}
                    <span className="truncate">{author}</span> ·{" "}
                    <span className="shrink-0">
                      <RelativeTime timestamp={DateTime.formatIso(last.createdAt)} />
                    </span>
                  </>
                ) : null}
              </div>
              {writable && canUndo ? (
                <Button
                  variant="ghost"
                  size="xs"
                  disabled={saving}
                  onClick={() =>
                    void write({
                      kind: "undo",
                      requestId: randomUUID(),
                      expectedRevision: revision,
                    })
                  }
                >
                  <Undo2Icon />
                  {gt({ context: "shared notes action" })`Undo`}
                </Button>
              ) : null}
              {writable && last ? (
                <Button variant="ghost" size="xs" disabled={saving} onClick={start}>
                  <FilePenLineIcon />
                  {gt({ context: "shared notes action" })`Edit`}
                </Button>
              ) : null}
            </header>
          ) : null}
          {!last ? (
            <div className="m-auto flex max-w-sm flex-col items-center gap-2 p-4 text-center">
              <NotebookPenIcon aria-hidden className="size-6 text-muted-foreground/60" />
              <p className="font-medium">{gt`No shared notes yet`}</p>
              <p className="text-xs text-muted-foreground">{gt`The main chat and all subagents can read and update the context, conclusions and agreements you write here.`}</p>
              {writable ? (
                <Button size="sm" variant="outline" onClick={start}>
                  <PlusIcon />
                  {gt`Start writing`}
                </Button>
              ) : null}
            </div>
          ) : (
            <div
              ref={preview}
              className="space-y-4 wrap-anywhere"
              onDoubleClick={(event) => {
                if (
                  !event.target ||
                  (event.target instanceof Element && event.target.closest("a,button,input"))
                )
                  return;
                start();
              }}
            >
              {blocks.map((block) => (
                <NoteBlock
                  key={block.id}
                  block={block}
                  latest={newestAgent === block}
                  threadRef={threadRef}
                  cwd={cwd}
                  onCheck={
                    writable && !saving
                      ? (text) =>
                          void write({
                            kind: "replace",
                            expectedRevision: revision,
                            requestId: randomUUID(),
                            text: markdown(
                              blocks.map((item) => (item === block ? { ...item, text } : item)),
                            ),
                          })
                      : undefined
                  }
                />
              ))}
            </div>
          )}
        </>
      )}
    </div>
  );
}
