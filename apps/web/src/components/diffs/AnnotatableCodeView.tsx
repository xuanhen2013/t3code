import type {
  AnnotationSide,
  CodeViewItem,
  DiffLineAnnotation,
  FileDiffMetadata,
  SelectedLineRange,
} from "@pierre/diffs";
import type { CodeViewHandle, CodeViewProps } from "@pierre/diffs/react";
import type { EnvironmentId, ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  FolderIcon,
  FolderOpenIcon,
  QuoteIcon,
} from "lucide-react";
import { useEffect, useState, type ReactNode, type Ref } from "react";

import { type DraftId, useComposerDraftStore } from "~/composerDraftStore";
import { fnv1a32, resolveFileDiffPath, resolveFileDiffPreviousPath } from "~/lib/diffRendering";
import {
  buildDiffReviewComment,
  relocateDiffReviewComment,
  restoreDiffReviewCommentRange,
  type ReviewCommentContext,
} from "~/reviewCommentContext";

import { nextFileCommentId } from "../files/fileCommentAnnotations";
import { Button } from "../ui/button";
import { DiffCommentAnnotation } from "./DiffCommentAnnotation";
import { visibleDiffDirectoryRows } from "./diffDirectoryRows";
import { StyledDiffCodeView, type StyledDiffCodeViewOptions } from "./StyledDiffCodeView";

interface DiffCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  range: SelectedLineRange;
  rangeLabel: string;
  text: string;
}

interface DiffCommentAnnotationGroup {
  entries: DiffCommentAnnotationEntry[];
  imagePath?: string;
}

type DiffCommentLineAnnotation = DiffLineAnnotation<DiffCommentAnnotationGroup>;
export type AnnotatableCodeViewHandle = CodeViewHandle<DiffCommentAnnotationGroup, undefined>;
const EMPTY_REVIEW_COMMENTS: ReadonlyArray<ReviewCommentContext> = [];

const DIRECTORY_HEADER_CSS = `
:host([data-diff-directory-row]) [data-diffs-header] {
  background-color: var(--muted) !important;
}
:host([data-diff-directory-row]) :is([data-title], [data-change-icon]) {
  display: none !important;
}
:host([data-diff-directory-row]) ::slotted([slot="header-prefix"]) {
  min-width: 0;
}
`;

function diffHeaderIndent(path: string) {
  return Math.min(path.split("/").length - 1, 8) * 12;
}

function markDirectoryHeader(node: HTMLDivElement | null) {
  const host = node?.closest("diffs-container");
  if (!host) return;
  host.setAttribute("data-diff-directory-row", "");
  return () => host.removeAttribute("data-diff-directory-row");
}

function DiffDirectoryHeader({
  path,
  collapsed,
  toggle,
}: {
  path: string;
  collapsed: boolean;
  toggle: (path: string) => void;
}) {
  const DirectionIcon = collapsed ? ChevronRightIcon : ChevronDownIcon;
  const DirectoryIcon = collapsed ? FolderIcon : FolderOpenIcon;
  return (
    <div
      data-diff-directory-header
      ref={markDirectoryHeader}
      className="flex min-w-0"
      style={{ paddingInlineStart: diffHeaderIndent(path) }}
    >
      <Button
        aria-label={path}
        aria-expanded={!collapsed}
        title={path}
        size="compact"
        variant="ghost"
        className="min-w-0 max-w-full"
        onClick={() => toggle(path)}
      >
        <DirectionIcon aria-hidden data-icon="inline-start" />
        <DirectoryIcon aria-hidden />
        <bdi className="truncate">{path.slice(path.lastIndexOf("/") + 1)}</bdi>
      </Button>
    </div>
  );
}

function annotationSide(range: SelectedLineRange): AnnotationSide {
  return (range.endSide ?? range.side) === "deletions" ? "deletions" : "additions";
}

function draftAnnotation(comment: ReviewCommentContext): DiffCommentLineAnnotation | null {
  const range = comment.selection;
  if (!range) return null;
  return {
    side: annotationSide(range),
    lineNumber: range.end,
    metadata: {
      entries: [{ id: comment.id, kind: "draft", range, rangeLabel: comment.rangeLabel, text: "" }],
    },
  };
}

function appendAnnotationEntry(
  annotations: ReadonlyArray<DiffCommentLineAnnotation>,
  range: SelectedLineRange,
  entry: DiffCommentAnnotationEntry,
): DiffCommentLineAnnotation[] {
  const side = annotationSide(range);
  const annotationIndex = annotations.findIndex(
    (annotation) => annotation.side === side && annotation.lineNumber === range.end,
  );
  if (annotationIndex < 0) {
    return [
      ...annotations,
      {
        side,
        lineNumber: range.end,
        metadata: { entries: [entry] },
      },
    ];
  }
  return annotations.map((annotation, index) =>
    index === annotationIndex
      ? {
          ...annotation,
          metadata: { entries: [...annotation.metadata.entries, entry] },
        }
      : annotation,
  );
}

interface AnnotatableCodeViewProps {
  environmentId?: EnvironmentId | undefined;
  projectId?: ProjectId | null | undefined;
  codeViewKey: string;
  files: ReadonlyArray<{
    fileDiff: FileDiffMetadata;
    filePath: string;
    fileKey: string;
    fileVersion: number;
    collapsed: boolean;
  }>;
  pendingFiles: ReadonlyArray<FileDiffMetadata>;
  directoryFolds?: {
    collapsedPaths: ReadonlySet<string>;
    toggle: (path: string) => void;
  };
  sectionId: string;
  sectionTitle: string;
  composerDraftTarget: ScopedThreadRef | DraftId;
  options: StyledDiffCodeViewOptions<DiffCommentAnnotationGroup>;
  viewerRef?: Ref<AnnotatableCodeViewHandle>;
  onScroll?: CodeViewProps<DiffCommentAnnotationGroup, undefined>["onScroll"];
  className?: string;
  renderCodeViewFooter?: () => ReactNode;
  unsafeCSSExtra?: string;
  renderHeaderMetadata?: (fileDiff: FileDiffMetadata, fileKey: string) => ReactNode;
  renderHeaderFilenameSuffix: (fileDiff: FileDiffMetadata) => ReactNode;
  renderHeaderPrefix: (
    fileDiff: FileDiffMetadata,
    fileKey: string,
    collapsed: boolean,
  ) => ReactNode;
  onFileCollapsedChange: (fileKey: string, collapsed: boolean) => void;
  /** Git sends no patch for an image, so its row can show the file at this path instead. */
  imagePreviewPath?: (fileDiff: FileDiffMetadata) => string | null;
  renderImagePreview?: (path: string) => ReactNode;
}

interface DiffSelectionContext {
  item: CodeViewItem<DiffCommentAnnotationGroup>;
}

export function AnnotatableCodeView({
  environmentId,
  projectId,
  codeViewKey,
  files,
  pendingFiles,
  directoryFolds,
  sectionId,
  sectionTitle,
  composerDraftTarget,
  options,
  viewerRef,
  onScroll,
  className,
  renderCodeViewFooter,
  unsafeCSSExtra,
  renderHeaderMetadata,
  renderHeaderFilenameSuffix,
  renderHeaderPrefix,
  onFileCollapsedChange,
  imagePreviewPath,
  renderImagePreview,
}: AnnotatableCodeViewProps) {
  const gt = useGT();
  const addReviewComment = useComposerDraftStore((store) => store.addReviewComment);
  const removeReviewComment = useComposerDraftStore((store) => store.removeReviewComment);
  const setReviewComments = useComposerDraftStore((store) => store.setReviewComments);
  const reviewComments = useComposerDraftStore(
    (store) => store.getComposerDraft(composerDraftTarget)?.reviewComments ?? EMPTY_REVIEW_COMMENTS,
  );
  const [selectedLines, setSelectedLines] = useState<{
    id: string;
    range: SelectedLineRange;
  } | null>(null);
  const [draft, setDraft] = useState<{
    fileKey: string;
    filePath: string;
    previousFilePath: string;
    fileVersion: number;
    comment: ReviewCommentContext;
  } | null>(null);
  const [draftText, setDraftText] = useState("");

  const filesByKey = new Map(files.map((file) => [file.fileKey, file]));
  if (
    draft !== null &&
    !filesByKey.has(draft.fileKey) &&
    // Lazy placeholders have provisional change types, so match both paths instead.
    !pendingFiles.some(
      (file) =>
        resolveFileDiffPath(file) === draft.filePath &&
        resolveFileDiffPreviousPath(file) === draft.previousFilePath,
    )
  ) {
    setDraft(null);
    setDraftText("");
    setSelectedLines(null);
  }
  const draftFile = draft ? filesByKey.get(draft.fileKey) : undefined;
  if (draft && draftFile && draftFile.fileVersion !== draft.fileVersion) {
    // A refresh can move the quoted lines; keep the draft on them, not on their old line numbers.
    const moved = relocateDiffReviewComment(draftFile.fileDiff, draft.comment);
    setDraft({ ...draft, fileVersion: draftFile.fileVersion, comment: moved ?? draft.comment });
    if (moved?.selection && selectedLines?.id === draft.fileKey) {
      setSelectedLines({ id: draft.fileKey, range: moved.selection });
    }
  }
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- queued comments live in the composer draft store; a refreshed diff moves the lines they quote, so their label and excerpt follow
  useEffect(() => {
    let moved = false;
    const next = reviewComments.map((comment) => {
      const file = files.find((candidate) => candidate.filePath === comment.filePath);
      if (
        !file ||
        comment.sectionId !== sectionId ||
        (comment.fenceLanguage ?? "diff") !== "diff"
      ) {
        return comment;
      }
      const relocated = relocateDiffReviewComment(file.fileDiff, comment);
      if (!relocated || relocated.diff === comment.diff) return comment;
      moved = true;
      return { ...comment, ...relocated };
    });
    if (moved) setReviewComments(composerDraftTarget, next);
  }, [composerDraftTarget, files, reviewComments, sectionId, setReviewComments]);

  const draftEntry = draft ? draftAnnotation(draft.comment) : null;
  const rows = directoryFolds
    ? visibleDiffDirectoryRows(files, directoryFolds.collapsedPaths)
    : files.map((file) => ({ type: "file" as const, file }));
  const items: CodeViewItem<DiffCommentAnnotationGroup>[] = rows.map((row) => {
    if (row.type === "directory") {
      // CodeView has no section item. A collapsed file keeps just its virtualized header.
      return {
        type: "file",
        id: `directory:${row.path}`,
        file: { name: row.path, contents: "" },
        collapsed: true,
      };
    }
    const { fileDiff, filePath, fileKey, fileVersion, collapsed } = row.file;
    const persisted = reviewComments
      .filter(
        (comment) =>
          comment.sectionId === sectionId &&
          comment.filePath === filePath &&
          (comment.fenceLanguage ?? "diff") === "diff" &&
          comment.text.trim().length > 0,
      )
      .reduce<DiffCommentLineAnnotation[]>((annotations, comment) => {
        const range = restoreDiffReviewCommentRange(fileDiff, comment);
        if (!range) return annotations;
        return appendAnnotationEntry(annotations, range, {
          id: comment.id,
          kind: "comment",
          range,
          rangeLabel: comment.rangeLabel,
          text: comment.text,
        });
      }, []);
    const imagePath = imagePreviewPath?.(fileDiff) ?? null;
    const annotations = [
      ...persisted,
      ...(draftEntry && draft?.fileKey === fileKey ? [draftEntry] : []),
      ...(imagePath === null
        ? []
        : [{ side: "additions" as const, lineNumber: 0, metadata: { entries: [], imagePath } }]),
    ];
    return {
      id: fileKey,
      type: "diff",
      fileDiff,
      annotations,
      collapsed,
      version: fnv1a32(
        `${fileVersion}:${collapsed ? "1" : "0"}:${imagePath ?? ""}:${annotations
          .flatMap((annotation) =>
            annotation.metadata.entries.map(
              (entry) => `${entry.id}:${entry.rangeLabel}:${entry.text}`,
            ),
          )
          .join(":")}`,
      ),
    };
  });

  const removeEntry = (entryId: string) => {
    setSelectedLines(null);
    if (draft?.comment.id === entryId) {
      setDraft(null);
      setDraftText("");
    } else {
      removeReviewComment(composerDraftTarget, entryId);
    }
  };

  const submitEntry = (entryId: string, text: string) => {
    if (draft?.comment.id !== entryId) return;
    addReviewComment(composerDraftTarget, { ...draft.comment, text: text.trim() });
    setSelectedLines(null);
    setDraft(null);
    setDraftText("");
  };

  const beginComment = (range: SelectedLineRange | null, context: DiffSelectionContext) => {
    if (!range) return;
    const item = context.item;
    const file = filesByKey.get(item.id);
    if (item.type !== "diff" || !file) return;
    const id = nextFileCommentId();
    const filePath = resolveFileDiffPath(item.fileDiff);
    const comment = buildDiffReviewComment({
      id,
      sectionId,
      sectionTitle,
      filePath,
      fileDiff: item.fileDiff,
      range,
      text: "",
    });
    if (!comment) return;
    setDraftText("");
    setDraft({
      fileKey: item.id,
      filePath,
      previousFilePath: resolveFileDiffPreviousPath(item.fileDiff),
      fileVersion: file.fileVersion,
      comment,
    });
  };

  const viewerCSS = directoryFolds ? DIRECTORY_HEADER_CSS + (unsafeCSSExtra ?? "") : unsafeCSSExtra;
  return (
    <StyledDiffCodeView<DiffCommentAnnotationGroup>
      key={codeViewKey}
      {...(viewerRef ? { viewerRef } : {})}
      {...(onScroll ? { onScroll } : {})}
      {...(className ? { className } : {})}
      {...(viewerCSS ? { unsafeCSSExtra: viewerCSS } : {})}
      {...(renderHeaderMetadata
        ? {
            renderHeaderMetadata: (item: CodeViewItem<DiffCommentAnnotationGroup>) =>
              item.type === "diff" ? renderHeaderMetadata(item.fileDiff, item.id) : null,
          }
        : {})}
      {...(renderCodeViewFooter ? { renderCodeViewFooter } : {})}
      items={items}
      selectedLines={selectedLines}
      onSelectedLinesChange={setSelectedLines}
      options={{
        ...options,
        enableGutterUtility: draft === null,
        enableLineSelection: draft === null,
        onGutterUtilityClick: beginComment,
        onItemCollapsedChange: (_item, nextItem) => {
          if (nextItem.type === "diff") {
            onFileCollapsedChange(nextItem.id, nextItem.collapsed === true);
          }
        },
      }}
      renderHeaderFilenameSuffix={(item) =>
        item.type === "diff" ? renderHeaderFilenameSuffix(item.fileDiff) : null
      }
      renderHeaderPrefix={(item) => {
        if (item.type === "file") {
          return directoryFolds ? (
            <DiffDirectoryHeader
              path={item.file.name}
              collapsed={directoryFolds.collapsedPaths.has(item.file.name)}
              toggle={directoryFolds.toggle}
            />
          ) : null;
        }
        const prefix = renderHeaderPrefix(item.fileDiff, item.id, item.collapsed === true);
        const indent = directoryFolds ? diffHeaderIndent(resolveFileDiffPath(item.fileDiff)) : 0;
        return indent > 0 ? (
          <div className="flex" style={{ marginInlineStart: indent }}>
            {prefix}
          </div>
        ) : (
          prefix
        );
      }}
      renderAnnotation={(...[annotation]) => {
        if (annotation.metadata.imagePath !== undefined) {
          return renderImagePreview?.(annotation.metadata.imagePath) ?? null;
        }
        const hasDraft = annotation.metadata.entries.some((entry) => entry.kind === "draft");
        return (
          <div
            className={hasDraft ? "py-1" : "divide-y divide-border/30 border-y border-border/30"}
          >
            {annotation.metadata.entries.map((entry) => (
              <DiffCommentAnnotation
                key={entry.id}
                environmentId={environmentId}
                projectId={projectId}
                ownerKey={JSON.stringify([
                  environmentId,
                  composerDraftTarget,
                  codeViewKey,
                  entry.id,
                ])}
                kind={entry.kind}
                rangeLabel={entry.rangeLabel}
                text={entry.kind === "draft" ? draftText : entry.text}
                onTextChange={setDraftText}
                onCancel={() => removeEntry(entry.id)}
                onComment={(text) => submitEntry(entry.id, text)}
                onDelete={() => removeEntry(entry.id)}
                {...(entry.kind === "draft"
                  ? {
                      secondaryAction: {
                        label: gt({
                          context: "verb, quotes selected code into the prompt",
                        })`Quote`,
                        icon: <QuoteIcon className="size-3" aria-hidden="true" />,
                        allowEmpty: true,
                        onAction: (text: string) => submitEntry(entry.id, text),
                      },
                    }
                  : {})}
              />
            ))}
          </div>
        );
      }}
    />
  );
}
