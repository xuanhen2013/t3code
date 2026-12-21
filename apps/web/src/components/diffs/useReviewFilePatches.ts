import { RegistryContext, useAtomValue } from "@effect/atom-react";
import type { FileDiffMetadata } from "@pierre/diffs";
import {
  CHECKPOINT_DIFF_TRUNCATED_MARKER,
  type EnvironmentId,
  type OrchestrationGetTurnDiffInput,
  type ReviewDiffFileStat,
  type ReviewDiffPreviewInput,
  type ReviewDiffPreviewSource,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { useContext, useState } from "react";
import { useStableCallback } from "~/hooks/useStableCallback";
import {
  getRenderablePatch,
  getRenderablePatchSections,
  resolveFileDiffPath,
  type RenderablePatch,
} from "~/lib/diffRendering";
import { orchestrationEnvironment } from "~/state/orchestration";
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
  const checkpointFiles = checkpoint
    ? checkpoint.files.toSorted((a, b) => filePathCollator.compare(a.path, b.path))
    : null;
  const reviewFiles = checkpointFiles ? [] : sortedReviewFiles(source);
  const files: ReadonlyArray<ReviewDiffFileStat> = checkpointFiles ?? reviewFiles;
  const automaticPaths = source ? files.slice(0, FILE_BATCH_SIZE).map((file) => file.path) : [];
  const [requested, setRequested] = useState(() => ({ scope, paths: automaticPaths }));
  const previousPaths = requested.scope === scope ? requested.paths : [];
  const paths = new Set([...previousPaths, ...automaticPaths]);
  if (requested.scope !== scope || paths.size !== previousPaths.length) {
    setRequested({ scope, paths: [...paths] });
  }
  const queryAt = (
    index: number,
  ): { readonly index: number; readonly request: FilePatchRequest } | null => {
    if (!enabled || !environmentId) return null;
    if (checkpoint && checkpointFiles) {
      const file = checkpointFiles[index];
      if (!file) return null;
      const target = { environmentId, input: { ...checkpoint.input, view: file.view } };
      return {
        index,
        request: {
          kind: "checkpoint",
          target,
          relativePath: file.relativePath,
        },
      };
    }
    const file = reviewFiles[index];
    if (!cwd || !source || !file) return null;
    const target: ReviewPatchTarget = {
      environmentId,
      input: {
        cacheKey: scope,
        ...(previewInput ? { preview: previewInput } : {}),
        request: {
          cwd,
          ...(baseRef ? { baseRef } : {}),
          ...(source.kind === "commit" ? { commitSha: source.id } : {}),
          ...(source.mergeBase ? { mergeBase: source.mergeBase } : {}),
          ignoreWhitespace,
          file: {
            path: file.path,
            previousPath: file.previousPath,
            ...(file.changeType ? { changeType: file.changeType } : {}),
            sourceKind: source.kind,
          },
        },
      },
    };
    return {
      index,
      request: { kind: "review", target },
    };
  };
  const queries = files.flatMap((file, index) => {
    const query = paths.has(file.path) ? queryAt(index) : null;
    return query ? [query] : [];
  });
  const queriedPatchesAtom = reviewPatchesAtom(
    JSON.stringify([theme, queries.map(({ index, request }) => [index, request])]),
  );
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
    const request = queries.find(({ index }) => files[index]?.path === path)?.request;
    if (request?.kind === "checkpoint") {
      registry.refresh(orchestrationEnvironment.turnDiff(request.target));
    } else if (request?.kind === "review") {
      registry.refresh(reviewEnvironment.diffFilePatch(request.target));
    }
  });
  const pendingIndex = files.findIndex((_, index) => {
    const patch = patches.get(index);
    return !patch || patch._tag === "Initial";
  });
  const settledFileCount = source
    ? pendingIndex < 0
      ? files.length
      : pendingIndex
    : preview?.kind === "files"
      ? preview.files.length
      : 0;
  const requestFiles = (added: string[]) =>
    setRequested((current) => {
      const previous = current.scope === scope ? current.paths : [];
      const next = new Set([...previous, ...added]);
      return next.size === previous.length ? current : { scope, paths: [...next] };
    });
  // The first unsettled file already requested means a batch is in flight; wait for it.
  const loadNextFiles = useStableCallback((mode?: "restore") => {
    if (queries.some(({ index }) => index === settledFileCount)) return;
    let end = settledFileCount + FILE_BATCH_SIZE;
    if (mode === "restore") {
      // Post-render restore requests are synchronous. Double the loaded prefix while patches
      // are cached, or a deep scroll can exhaust React's update depth four files at a time.
      end = settledFileCount;
      while (end < settledFileCount * 2) {
        const next = queryAt(end);
        if (!next) break;
        const result =
          next.request.kind === "checkpoint"
            ? registry.get(orchestrationEnvironment.turnDiff(next.request.target))
            : registry.get(reviewEnvironment.diffFilePatch(next.request.target));
        if (result._tag === "Initial") {
          end += FILE_BATCH_SIZE;
          break;
        }
        end++;
      }
    }
    if (end > settledFileCount)
      requestFiles(files.slice(settledFileCount, end).map((file) => file.path));
  });
  const requestFile = useStableCallback((path: string) => {
    if (files.some((file) => file.path === path)) requestFiles([path]);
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
        return [
          {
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
          },
        ];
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

function sortedReviewFiles(source: ReviewDiffPreviewSource | null) {
  return source?.files?.toSorted((a, b) => filePathCollator.compare(a.path, b.path)) ?? [];
}

type ReviewPatchTarget = Parameters<typeof reviewEnvironment.diffFilePatch>[0];
type FilePatchRequest =
  | { readonly kind: "review"; readonly target: ReviewPatchTarget }
  | {
      readonly kind: "checkpoint";
      readonly target: Parameters<typeof orchestrationEnvironment.turnDiff>[0];
      readonly relativePath: string;
    };

interface ParsedFilePatch {
  readonly patch: RenderablePatch | null;
  readonly truncated: boolean;
}

const parsedPatchAtom = Atom.family((key: string) => {
  const [theme, request] = JSON.parse(key) as ["light" | "dark", FilePatchRequest];
  if (request.kind === "checkpoint") {
    return Atom.map(orchestrationEnvironment.turnDiff(request.target), (result) =>
      AsyncResult.map(result, (source): ParsedFilePatch => {
        const truncated = source.diff.endsWith(CHECKPOINT_DIFF_TRUNCATED_MARKER);
        const text = truncated
          ? source.diff.slice(0, -CHECKPOINT_DIFF_TRUNCATED_MARKER.length)
          : source.diff;
        const diff = truncated ? text.slice(0, text.lastIndexOf("\n") + 1) : text;
        const patch = getRenderablePatchSections(
          [{ key: request.relativePath, relativePath: request.relativePath, diff }],
          `diff-panel:${theme}`,
          { compactPartialHunkOffsets: true },
        );
        return { patch, truncated };
      }),
    );
  }
  return Atom.map(reviewEnvironment.diffFilePatch(request.target), (result) =>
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
});

const reviewPatchesAtom = Atom.family((key: string) => {
  const [theme, entries] = JSON.parse(key) as [
    "light" | "dark",
    ReadonlyArray<readonly [number, FilePatchRequest]>,
  ];
  const parsed = entries.map(
    ([index, target]) => [index, parsedPatchAtom(JSON.stringify([theme, target]))] as const,
  );
  return Atom.make((get) => new Map(parsed.map(([index, atom]) => [index, get(atom)])));
});
