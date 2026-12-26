import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type OrchestrationGetTurnDiffInput,
} from "@t3tools/contracts/checkpointDiff";
import type {
  ReviewDiffFileStat,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewSource,
} from "@t3tools/contracts/review";
import { reviewFileGroupSize, reviewFilePatchQueries } from "@t3tools/client-runtime/state/review";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import { orchestrationEnvironment } from "~/state/orchestration";
import {
  getRenderablePatchSections,
  getRenderablePatch,
  resolveFileDiffPath,
  type RenderablePatch,
} from "~/lib/diffRendering";
import { useEnvironmentSupportsReviewFileGroups } from "~/state/entities";
import { reviewEnvironment } from "~/state/review";

const filePathCollator = new Intl.Collator(undefined, {
  numeric: true,
  sensitivity: "base",
});
const FILE_BATCH_SIZE = 4;

type CheckpointFileView = Extract<OrchestrationGetTurnDiffInput["view"], { kind: "file" }>;

export interface CheckpointFilePatchSource {
  readonly input: Omit<OrchestrationGetTurnDiffInput, "view">;
  readonly files: ReadonlyArray<
    ReviewDiffFileStat & {
      readonly view: CheckpointFileView;
      readonly relativePath: string;
    }
  >;
}

export function useReviewFilePatches({
  enabled = true,
  environmentId,
  cwd,
  source,
  baseRef,
  ignoreWhitespace,
  theme,
  previewInput,
  preview,
  startsFolded,
  checkpoint,
}: {
  enabled?: boolean;
  environmentId: EnvironmentId | undefined;
  cwd: string | undefined;
  source: ReviewDiffPreviewSource | null;
  baseRef: string | null;
  ignoreWhitespace: boolean;
  theme: "light" | "dark";
  /** The preview the file list came from; a newer revision of it refreshes loaded patches. */
  previewInput: ReviewDiffPreviewInput | undefined;
  preview: RenderablePatch | null;
  /** Folded files leave the end of a short list in view, so one read loads all of it. */
  startsFolded: boolean;
  checkpoint?: CheckpointFilePatchSource | null;
}) {
  const registry = useContext(RegistryContext);
  const scope = JSON.stringify([
    environmentId,
    cwd,
    source?.kind,
    source?.baseRef,
    source?.headRef,
    baseRef,
    ignoreWhitespace,
    checkpoint?.input,
  ]);
  const [cache] = useState(createReviewPatchCache);
  const rows = cache.rows(checkpoint?.files ?? source?.files, scope);
  const files = rows.files;
  // One read of many files costs the server about what one file does. An older server reads each
  // file alone.
  const readsGroups = useEnvironmentSupportsReviewFileGroups(environmentId ?? null) && !checkpoint;
  const batchEnd = (start: number) =>
    start + Math.max(FILE_BATCH_SIZE, readsGroups ? reviewFileGroupSize(files.slice(start)) : 0);
  const fitsOneRead = readsGroups && reviewFileGroupSize(files) === files.length;
  const automaticPaths = source
    ? files
        .slice(0, startsFolded && fitsOneRead ? files.length : FILE_BATCH_SIZE)
        .map((file) => file.path)
    : [];
  const [requested, setRequested] = useState(() => ({ scope, paths: automaticPaths }));
  const previousPaths = requested.scope === scope ? requested.paths : [];
  const paths = new Set([...previousPaths, ...automaticPaths]);
  if (requested.scope !== scope || paths.size !== previousPaths.length) {
    setRequested({ scope, paths: [...paths] });
  }
  const queryAt = cache.queries(
    rows,
    enabled && environmentId && checkpoint
      ? { environmentId, checkpoint: checkpoint.input }
      : enabled && environmentId && cwd && source
        ? {
            environmentId,
            sourceKind: source.kind,
            input: {
              cacheKey: scope,
              ...(previewInput ? { preview: previewInput } : {}),
              request: {
                cwd,
                ...(baseRef ? { baseRef } : {}),
                ...(source.kind === "commit" ? { commitSha: source.id } : {}),
                ...(source.mergeBase ? { mergeBase: source.mergeBase } : {}),
                ignoreWhitespace,
              },
            },
          }
        : null,
  );
  // The state's own array while nothing was added, so an unchanged request keeps its atom.
  const selection = cache.selection(
    rows,
    queryAt,
    paths.size === previousPaths.length ? previousPaths : [...paths],
    theme,
  );
  const queriedPatchesAtom = selection.atom;
  const livePatches = useAtomValue(queriedPatchesAtom);
  const [retainedPatches, setRetainedPatches] = useState<{
    readonly scope: string;
    readonly patches: typeof livePatches;
  } | null>(null);
  const hasPatchSource = source !== null || checkpoint != null;
  if (
    enabled &&
    hasPatchSource &&
    (retainedPatches?.scope !== scope || retainedPatches.patches !== livePatches)
  ) {
    setRetainedPatches({ scope, patches: livePatches });
  } else if (retainedPatches !== null && (!hasPatchSource || retainedPatches.scope !== scope)) {
    setRetainedPatches(null);
  }
  const patches =
    !enabled && hasPatchSource && retainedPatches?.scope === scope
      ? retainedPatches.patches
      : livePatches;
  const retry = useStableCallback((path: string) => {
    const index = selection.indices.find((index) => files[index]?.path === path);
    const query = index === undefined ? null : queryAt(index);
    if (query) registry.refresh<Atom.Type<ReviewPatchQuery["atom"]>>(query.atom);
  });
  const isPendingAt = (index: number) => (patches.get(index)?._tag ?? "Initial") === "Initial";
  const pendingIndex = files.findIndex((_, index) => isPendingAt(index));
  const settledFileCount = hasPatchSource
    ? pendingIndex < 0
      ? files.length
      : pendingIndex
    : preview?.kind === "files"
      ? preview.files.length
      : 0;
  const requestFiles = (added: string[]) =>
    setRequested((current) => {
      const previous = current.scope === scope ? current.paths : [];
      // The read that has the first of them also has those that belong with it.
      if (added.length === 0 || previous.includes(added[0]!)) return current;
      return { scope, paths: [...new Set([...previous, ...added])] };
    });
  // The first unsettled file already requested means a batch is in flight; wait for it.
  const loadNextFiles = useStableCallback((mode?: "restore") => {
    if (selection.indices.includes(settledFileCount)) return;
    let end = batchEnd(settledFileCount);
    if (mode === "restore") {
      // Post-render restore requests are synchronous. Double the loaded prefix while patches
      // are cached, or a deep scroll can exhaust React's update depth four files at a time.
      end = settledFileCount;
      while (end < settledFileCount * 2) {
        const next = queryAt(end);
        if (!next) break;
        if (registry.get<Atom.Type<ReviewPatchQuery["atom"]>>(next.atom)._tag === "Initial") {
          end = batchEnd(end);
          break;
        }
        end++;
      }
    }
    if (end > settledFileCount)
      requestFiles(files.slice(settledFileCount, end).map((file) => file.path));
  });
  /**
   * Loads a file. While a whole batch above it has no lines either, the reader is ahead of the
   * loads: then the same read also has those of `next` below it.
   */
  const requestFile = useStableCallback((path: string, next?: ReadonlySet<string>) => {
    const start = files.findIndex((file) => file.path === path);
    if (start < 0) return;
    const wanted = files.slice(start).filter((file, index) => index === 0 || next?.has(file.path));
    const isAhead = start >= FILE_BATCH_SIZE && isPendingAt(start - FILE_BATCH_SIZE);
    const size = readsGroups && isAhead ? reviewFileGroupSize(wanted) : 1;
    requestFiles(wanted.slice(0, size).map((file) => file.path));
  });
  const renderableFiles = hasPatchSource
    ? files.flatMap((file, index): FileDiffMetadata[] => {
        const result = patches.get(index);
        const value = result && Option.getOrUndefined(AsyncResult.value(result));
        if (value?.patch?.kind === "files") {
          const loaded = value.patch.files.filter(
            (candidate) => resolveFileDiffPath(candidate) === file.path,
          );
          if (loaded.length > 0) return loaded;
        }
        return [rows.pending[index]!];
      })
    : (preview?.kind === "files" ? preview.files : []).toSorted((a, b) =>
        filePathCollator.compare(resolveFileDiffPath(a), resolveFileDiffPath(b)),
      );
  const fileStates = new Map(
    files.map((file, index) => {
      const patch = patches.get(index);
      return [
        file.path,
        {
          error:
            patch?._tag === "Failure" ||
            (patch?._tag === "Success" &&
              (patch.value.patch?.kind !== "files" ||
                !patch.value.patch.files.some(
                  (candidate) => resolveFileDiffPath(candidate) === file.path,
                ))),
          truncated: patch?._tag === "Success" && patch.value.truncated,
        },
      ] as const;
    }),
  );
  return {
    fileStates,
    isPending:
      enabled &&
      [...livePatches.values()].some((patch) => patch._tag === "Initial" || patch.waiting),
    retry,
    requestFile,
    renderableFiles,
    remainingFileCount: source ? files.length - settledFileCount : 0,
    loadNextFiles,
  };
}

type GitPatchQuery = ReturnType<typeof reviewEnvironment.diffFilePatch>;
type ReviewPatchQuery =
  | { readonly kind: "review"; readonly atom: GitPatchQuery }
  | {
      readonly kind: "checkpoint";
      readonly atom: ReturnType<typeof orchestrationEnvironment.turnDiff>;
      readonly relativePath: string;
    };
type ReviewPatchQueryAt = (index: number) => ReviewPatchQuery | null;
type ReviewPatchRequest =
  | Omit<Parameters<typeof reviewFilePatchQueries<GitPatchQuery>>[1], "files">
  | {
      readonly environmentId: EnvironmentId;
      readonly checkpoint: CheckpointFilePatchSource["input"];
    };
type ReviewFiles = NonNullable<ReviewDiffPreviewSource["files"]>;
interface ReviewPatchRows {
  readonly files: ReviewFiles;
  readonly pending: ReadonlyArray<FileDiffMetadata>;
}

function filePatchQueries(files: ReviewFiles, request: ReviewPatchRequest): ReviewPatchQueryAt {
  if ("checkpoint" in request) {
    return (index) => {
      const file = files[index];
      if (!file || !("view" in file) || !("relativePath" in file)) return null;
      const { view, relativePath } = file as CheckpointFilePatchSource["files"][number];
      return {
        kind: "checkpoint",
        atom: orchestrationEnvironment.turnDiff({
          environmentId: request.environmentId,
          input: { ...request.checkpoint, view },
        }),
        relativePath,
      };
    };
  }
  const queryAt = reviewFilePatchQueries(reviewEnvironment.diffFilePatch, { ...request, files });
  return (index) => {
    const atom = queryAt(index);
    return atom ? { kind: "review", atom } : null;
  };
}

const NO_QUERIES: ReviewPatchQueryAt = () => null;

/**
 * One mounted hook's sorted rows, placeholders, patch queries and aggregate atom, each kept while
 * its inputs hold. Rebuilding them per render made every loaded batch cost as much as all the
 * files requested before it.
 */
function createReviewPatchCache() {
  let rows:
    | (ReviewPatchRows & { readonly source: ReviewFiles | undefined; readonly scope: string })
    | undefined;
  let queries:
    | { readonly rows: ReviewPatchRows; readonly key: string; readonly at: ReviewPatchQueryAt }
    | undefined;
  let selection:
    | {
        readonly rows: ReviewPatchRows;
        readonly queryAt: ReviewPatchQueryAt;
        readonly paths: ReadonlyArray<string>;
        readonly theme: "light" | "dark";
        readonly indices: ReadonlyArray<number>;
        readonly atom: Atom.Atom<ReadonlyMap<number, ReviewPatchResult>>;
      }
    | undefined;
  return {
    rows(sourceFiles: ReviewFiles | undefined, scope: string): ReviewPatchRows {
      if (rows && rows.source === sourceFiles && rows.scope === scope) return rows;
      const files = sourceFiles?.toSorted((a, b) => filePathCollator.compare(a.path, b.path)) ?? [];
      rows = {
        source: sourceFiles,
        scope,
        files,
        pending: files.map((file) => ({
          name: file.path,
          ...(file.previousPath ? { prevName: file.previousPath } : {}),
          type: file.changeType ?? (file.previousPath ? "rename-changed" : "change"),
          hunks: [],
          additionLines: [],
          deletionLines: [],
          additionCharacterCount: 0,
          deletionCharacterCount: 0,
          splitLineCount: 0,
          unifiedLineCount: 0,
          isPartial: true,
          cacheKey: `${scope}:${file.path}:pending`,
        })),
      };
      return rows;
    },
    queries(current: ReviewPatchRows, request: ReviewPatchRequest | null): ReviewPatchQueryAt {
      if (!request) {
        // A hidden panel keeps its queries for the same rows; another file list releases them.
        if (queries?.rows !== current) queries = undefined;
        return NO_QUERIES;
      }
      const key = JSON.stringify(request);
      if (queries?.rows !== current || queries.key !== key) {
        queries = {
          rows: current,
          key,
          at: filePatchQueries(current.files, request),
        };
      }
      return queries.at;
    },
    selection(
      current: ReviewPatchRows,
      queryAt: ReviewPatchQueryAt,
      paths: ReadonlyArray<string>,
      theme: "light" | "dark",
    ) {
      if (
        selection?.rows === current &&
        selection.queryAt === queryAt &&
        selection.paths === paths &&
        selection.theme === theme
      ) {
        return selection;
      }
      const requested = new Set(paths);
      const parsed: Array<readonly [number, Atom.Atom<ReviewPatchResult>]> = [];
      for (const [index, file] of current.files.entries()) {
        const query = requested.has(file.path) ? queryAt(index) : null;
        if (query) parsed.push([index, parsedPatchAtom(theme, query)]);
      }
      selection = {
        rows: current,
        queryAt,
        paths,
        theme,
        indices: parsed.map(([index]) => index),
        atom: Atom.make((get) => new Map(parsed.map(([index, atom]) => [index, get(atom)]))),
      };
      return selection;
    },
  };
}

interface ParsedFilePatch {
  readonly patch: RenderablePatch | null;
  readonly truncated: boolean;
}

function createParsedPatchAtom(theme: "light" | "dark", query: ReviewPatchQuery) {
  if (query.kind === "checkpoint") {
    return Atom.map(query.atom, (result) =>
      AsyncResult.map(result, (source): ParsedFilePatch => {
        const truncated = source.diff.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER);
        const text = truncated
          ? source.diff.slice(0, -CHECKPOINT_DIFF_TRUNCATED_MARKER.length)
          : source.diff;
        const diff = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
        const patch = getRenderablePatchSections(
          [{ key: query.relativePath, relativePath: query.relativePath, diff }],
          `diff-panel:${theme}`,
          { compactPartialHunkOffsets: true },
        );
        return { patch, truncated };
      }),
    );
  }
  return Atom.map(query.atom, (result) =>
    AsyncResult.map(result, (source): ParsedFilePatch => {
      let patch = getRenderablePatch(source.diff, `diff-panel:${theme}`, {
        compactPartialHunkOffsets: true,
      });
      if (patch?.kind === "files" && patch.files.length === 1 && source.files?.length === 1) {
        const stat = source.files[0]!;
        const file = { ...patch.files[0]!, name: stat.path };
        if (stat.previousPath !== null) file.prevName = stat.previousPath;
        else delete file.prevName;
        patch = { ...patch, files: [file] };
      }
      return { patch, truncated: source.truncated };
    }),
  );
}
type ParsedPatchAtom = ReturnType<typeof createParsedPatchAtom>;
type ReviewPatchResult = Atom.Type<ParsedPatchAtom>;

// Keyed weakly by the query, which the runtime already holds one of per target, so a parsed patch
// goes when its query does.
const parsedPatchAtoms = {
  light: new WeakMap<ReviewPatchQuery["atom"], ParsedPatchAtom>(),
  dark: new WeakMap<ReviewPatchQuery["atom"], ParsedPatchAtom>(),
};

function parsedPatchAtom(theme: "light" | "dark", query: ReviewPatchQuery) {
  const cache = parsedPatchAtoms[theme];
  let atom = cache.get(query.atom);
  if (!atom) {
    atom = createParsedPatchAtom(theme, query);
    cache.set(query.atom, atom);
  }
  return atom;
}
