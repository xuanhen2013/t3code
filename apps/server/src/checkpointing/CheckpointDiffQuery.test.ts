import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it, vi } from "@effect/vitest";
import { CheckpointRef, CheckpointScopeId, RunId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { checkpointRefForScopeOrdinal } from "../orchestration-v2/CheckpointService.ts";
import { OrchestratorProjectionError } from "../orchestration-v2/Orchestrator.ts";
import type { ProjectionCheckpointContext } from "../orchestration-v2/ProjectionStore.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as CheckpointDiffQuery from "./CheckpointDiffQuery.ts";
import * as CheckpointStore from "./CheckpointStore.ts";
import { CheckpointRefUnavailableError, CheckpointTurnRangeUnavailableError } from "./Errors.ts";

const threadId = ThreadId.make("thread:checkpoint-diff-v2");
const firstRunId = RunId.make("run:checkpoint-diff-v2:1");
const secondRunId = RunId.make("run:checkpoint-diff-v2:2");
const firstScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:1");
const secondScopeId = CheckpointScopeId.make("scope:checkpoint-diff-v2:2");
const secondRef = CheckpointRef.make("refs/t3/test/second");

function makeProjection(): ProjectionCheckpointContext {
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: firstRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "root_run", cwd: "/repo" },
    ],
    checkpoints: [
      {
        scopeId: secondScopeId,
        runId: secondRunId,
        ordinalWithinScope: 1,
        appRunOrdinal: 2,
        status: "ready",
        ref: secondRef,
      },
    ],
  };
}

function layerFor(input: {
  readonly projection: Effect.Effect<ProjectionCheckpointContext, OrchestratorProjectionError>;
  readonly diffCheckpoints?: CheckpointStore.CheckpointStore["Service"]["diffCheckpoints"];
  readonly authoredPaths?: ReadonlySet<string>;
}) {
  return CheckpointDiffQuery.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () => input.projection,
        }),
        Layer.mock(CheckpointStore.CheckpointStore)({
          diffCheckpoints: input.diffCheckpoints ?? (() => Effect.succeed("diff")),
          listAuthoredPaths: () => Effect.succeed(input.authoredPaths ?? null),
        }),
      ),
    ),
    Layer.provideMerge(Layer.merge(NodeCrypto.layer, NodeServices.layer)),
  );
}

it.effect("excludes ready checkpoints from rolled-back runs", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      runs: projection.runs.map((run) =>
        run.id === secondRunId ? { ...run, status: "rolled_back" as const } : run,
      ),
      checkpoints: [
        {
          ...projection.checkpoints[0]!,
          scopeId: firstScopeId,
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        },
        ...projection.checkpoints,
      ],
    }),
  });

  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const error = yield* query
      .getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 })
      .pipe(Effect.flip);

    assert.instanceOf(error, CheckpointTurnRangeUnavailableError);
    assert.deepEqual(
      {
        requestedTurnCount: error.requestedTurnCount,
        availableTurnCount: error.availableTurnCount,
      },
      { requestedTurnCount: 2, availableTurnCount: 1 },
    );
  }).pipe(Effect.provide(layer));
});

function makeProjectionAfterStoppedRun(stoppedRunCheckpoint: boolean) {
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const checkpoint = (
    ordinalWithinScope: number,
    runId: RunId | null,
  ): ProjectionCheckpointContext["checkpoints"][number] => ({
    scopeId: firstScopeId,
    runId,
    ordinalWithinScope,
    appRunOrdinal: runId === null ? null : ordinalWithinScope,
    status: "ready",
    ref: CheckpointRef.make(`refs/t3/test/ordinal/${ordinalWithinScope}`),
  });
  return {
    runs: [
      { id: firstRunId, ordinal: 1, status: "completed" },
      { id: secondRunId, ordinal: 2, status: "interrupted" },
      { id: thirdRunId, ordinal: 3, status: "completed" },
    ],
    checkpointScopes: [
      { id: firstScopeId, runId: thirdRunId, kind: "root_run", cwd: "/repo" },
      { id: secondScopeId, runId: secondRunId, kind: "tool", cwd: "/repo" },
    ],
    checkpoints: [
      {
        ...checkpoint(2, null),
        scopeId: secondScopeId,
        ref: CheckpointRef.make("refs/t3/test/tool/2"),
      },
      checkpoint(0, null),
      checkpoint(1, firstRunId),
      checkpoint(2, stoppedRunCheckpoint ? secondRunId : null),
      checkpoint(3, thirdRunId),
    ],
  } satisfies ProjectionCheckpointContext;
}

it.effect.each([false, true])(
  "diffs a stopped run and the turn after it from their checkpoints (stopped run captured: %s)",
  (stoppedRunCheckpoint) => {
    const diffCheckpoints = vi.fn((_input: CheckpointStore.DiffCheckpointsInput) =>
      Effect.succeed("diff --git a/file b/file"),
    );
    const layer = layerFor({
      projection: Effect.succeed(makeProjectionAfterStoppedRun(stoppedRunCheckpoint)),
      diffCheckpoints,
    });

    return Effect.gen(function* () {
      const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
      const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 2, toTurnCount: 3 });

      assert.strictEqual(result.diff, "diff --git a/file b/file");
      yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 3 });
      yield* query.getFullThreadDiff({ threadId, toTurnCount: 3 });
      assert.deepEqual(
        diffCheckpoints.mock.calls.map(([input]) => ({
          from: input.fromCheckpointRef,
          to: input.toCheckpointRef,
        })),
        [
          { from: "refs/t3/test/ordinal/2", to: "refs/t3/test/ordinal/3" },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/3" },
          {
            from: yield* checkpointRefForScopeOrdinal({
              scopeId: firstScopeId,
              ordinalWithinScope: 0,
            }),
            to: "refs/t3/test/ordinal/3",
          },
        ],
      );
      const stoppedTurn = query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
      if (stoppedRunCheckpoint) {
        // The stopped run's own checkpoint makes it a turn with a diff.
        yield* stoppedTurn;
        const [stoppedInput] = diffCheckpoints.mock.calls.at(-1)!;
        assert.deepEqual(
          { from: stoppedInput.fromCheckpointRef, to: stoppedInput.toCheckpointRef },
          { from: "refs/t3/test/ordinal/1", to: "refs/t3/test/ordinal/2" },
        );
        return;
      }
      const stoppedTurnError = yield* stoppedTurn.pipe(Effect.flip);
      assert.instanceOf(stoppedTurnError, CheckpointRefUnavailableError);
      assert.deepEqual(
        { checkpoint: stoppedTurnError.checkpoint, turnCount: stoppedTurnError.turnCount },
        { checkpoint: "to", turnCount: 2 },
      );
    }).pipe(Effect.provide(layer));
  },
);

const layerVcsProcess = VcsProcess.layer.pipe(Layer.provide(NodeServices.layer));
const layerStore = CheckpointStore.layer.pipe(
  Layer.provide(VcsDriverRegistry.layer.pipe(Layer.provide(layerVcsProcess))),
  Layer.provide(NodeServices.layer),
);
const layerTest = Layer.merge(layerStore, layerVcsProcess).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

it.effect("shares the turn and full-thread diff budget across real Git batches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const process = yield* VcsProcess.VcsProcess;
    const store = yield* CheckpointStore.CheckpointStore;
    const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-aggregate-" });
    const git = (args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
      process.run({
        operation: "CheckpointDiffQuery.test.git",
        command: "git",
        cwd,
        args,
        ...(env === undefined ? {} : { env }),
      });
    yield* git(["init"]);
    yield* git(["config", "user.email", "test@test.com"]);
    yield* git(["config", "user.name", "Test"]);
    yield* fs.writeFileString(path.join(cwd, "README.md"), "initial\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "initial"]);

    const threadId = ThreadId.make("thread:aggregate-runtime");
    const runId = RunId.make("run:aggregate-runtime");
    const scopeId = CheckpointScopeId.make("scope:aggregate-runtime");
    const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
      scopeId,
      ordinalWithinScope: 0,
    });
    const toCheckpointRef = CheckpointRef.make("refs/t3/test/aggregate-after");
    yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
    // The old commit models files imported by a pull after the baseline was captured.
    yield* fs.writeFileString(path.join(cwd, "upstream.ts"), "imported\n");
    yield* git(["add", "."]);
    yield* git(["commit", "-m", "imported"], {
      ...globalThis.process.env,
      GIT_COMMITTER_DATE: "2000-01-01T00:00:00Z",
    });
    const ownPaths = Array.from({ length: 1_600 }, (_, index) => `src/module-${index}/file.ts`);
    yield* Effect.forEach(
      ownPaths,
      (file) =>
        Effect.gen(function* () {
          yield* fs.makeDirectory(path.dirname(path.join(cwd, file)), { recursive: true });
          yield* fs.writeFileString(path.join(cwd, file), `${"x".repeat(12_000)}\n`);
        }),
      { concurrency: 16, discard: true },
    );
    yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });

    const patchSizes: number[] = [];
    const diffReads: CheckpointStore.DiffCheckpointsInput[] = [];
    const query = yield* CheckpointDiffQuery.make.pipe(
      Effect.provide(
        Layer.mock(ThreadManagement.ThreadManagementService)({
          getCheckpointContext: () =>
            Effect.succeed({
              runs: [{ id: runId, ordinal: 1, status: "completed" }],
              checkpointScopes: [{ id: scopeId, runId, kind: "root_run", cwd }],
              checkpoints: [
                {
                  scopeId,
                  runId,
                  ordinalWithinScope: 1,
                  appRunOrdinal: 1,
                  status: "ready",
                  ref: toCheckpointRef,
                },
              ],
            }),
        }),
      ),
      Effect.provideService(CheckpointStore.CheckpointStore, {
        ...store,
        diffCheckpoints: (input) => {
          diffReads.push(input);
          return store.diffCheckpoints(input).pipe(
            Effect.tap((patch) =>
              Effect.sync(() => {
                if (input.format !== "numstat") {
                  patchSizes.push(Buffer.byteLength(patch));
                }
              }),
            ),
          );
        },
      }),
    );
    const turnFiles = yield* query.getTurnDiff({
      threadId,
      fromTurnCount: 0,
      toTurnCount: 1,
      view: { kind: "files" },
    });
    const fullThreadFiles = yield* query.getFullThreadDiff({
      threadId,
      toTurnCount: 1,
      view: { kind: "files" },
    });
    const expectedFiles = ownPaths
      .map((path) => ({ path, previousPath: null, additions: 1, deletions: 0 }))
      .toSorted((left, right) => left.path.localeCompare(right.path));
    assert.strictEqual(turnFiles.diff, "");
    assert.strictEqual(fullThreadFiles.diff, "");
    assert.deepEqual(turnFiles.files, expectedFiles);
    assert.deepEqual(fullThreadFiles.files, expectedFiles);
    assert.isTrue(diffReads.length > 0);
    assert.isTrue(diffReads.every((input) => input.format === "numstat"));
    assert.isEmpty(patchSizes);
    const turn = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 1 });
    const turnPatchSizes = patchSizes.splice(0);
    const fullThread = yield* query.getFullThreadDiff({ threadId, toTurnCount: 1 });
    assert.isTrue(fullThread.diff === turn.diff);
    assert.isAtMost(Buffer.byteLength(turn.diff), 10_000_000);
    assert.isTrue(turn.diff.endsWith("\n\n[truncated]"));
    assert.include(turn.diff, "src/module-0/file.ts");
    assert.notInclude(turn.diff, "upstream.ts");
    assert.lengthOf(turnPatchSizes, 2);
    assert.deepEqual(patchSizes, turnPatchSizes);
    assert.isBelow(turnPatchSizes[0]!, 10_000_000);
    assert.strictEqual(
      turnPatchSizes.reduce((sum, size) => sum + size, 0),
      10_000_001,
    );
  }).pipe(Effect.provide(layerTest)),
);

it.effect(
  "lists exact Git stats and fetches a bounded literal file patch from the checkpoints",
  () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const process = yield* VcsProcess.VcsProcess;
      const store = yield* CheckpointStore.CheckpointStore;
      const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-diff-files-" });
      const git = (args: ReadonlyArray<string>) =>
        process.run({ operation: "CheckpointDiffQuery.test.git", command: "git", cwd, args });
      yield* git(["init"]);
      yield* git(["config", "user.email", "test@test.com"]);
      yield* git(["config", "user.name", "Test"]);
      const oldPath = "old[1].txt";
      const newPath = "new[1].txt";
      const lines = Array.from({ length: 120 }, (_, index) => `line ${index + 1}\n`);
      const hugeLines = Array.from({ length: 120 }, (_, index) => `huge line ${index + 1}\n`);
      yield* fs.writeFileString(path.join(cwd, oldPath), lines.join(""));
      yield* fs.writeFileString(path.join(cwd, "new1.txt"), "lookalike old\n");
      yield* fs.writeFileString(path.join(cwd, "space.txt"), "const x = 1;\n");
      yield* fs.writeFileString(path.join(cwd, "huge.txt"), hugeLines.join(""));
      yield* git(["add", "."]);
      yield* git(["commit", "-m", "initial"]);

      const threadId = ThreadId.make("thread:file-patches");
      const runId = RunId.make("run:file-patches");
      const scopeId = CheckpointScopeId.make("scope:file-patches");
      const fromCheckpointRef = yield* checkpointRefForScopeOrdinal({
        scopeId,
        ordinalWithinScope: 0,
      });
      const toCheckpointRef = CheckpointRef.make("refs/t3/test/file-patches-after");
      yield* store.captureCheckpoint({ cwd, checkpointRef: fromCheckpointRef });
      yield* fs.rename(path.join(cwd, oldPath), path.join(cwd, newPath));
      lines[79] = "changed line 80\n";
      yield* fs.writeFileString(path.join(cwd, newPath), lines.join(""));
      yield* fs.writeFileString(path.join(cwd, "new1.txt"), "lookalike new\n");
      yield* fs.writeFileString(path.join(cwd, "space.txt"), "const   x = 1;\n");
      yield* fs.writeFileString(
        path.join(cwd, "huge.txt"),
        hugeLines.join("") + `${"large line ".repeat(12)}\n`.repeat(10_000),
      );
      yield* store.captureCheckpoint({ cwd, checkpointRef: toCheckpointRef });
      yield* fs.writeFileString(path.join(cwd, newPath), "unsnapshotted worktree change\n");

      const diffReads: CheckpointStore.DiffCheckpointsInput[] = [];
      const query = yield* CheckpointDiffQuery.make.pipe(
        Effect.provide(
          Layer.mock(ThreadManagement.ThreadManagementService)({
            getCheckpointContext: () =>
              Effect.succeed({
                runs: [{ id: runId, ordinal: 1, status: "completed" }],
                checkpointScopes: [{ id: scopeId, runId, kind: "root_run", cwd }],
                checkpoints: [
                  {
                    scopeId,
                    runId,
                    ordinalWithinScope: 1,
                    appRunOrdinal: 1,
                    status: "ready",
                    ref: toCheckpointRef,
                  },
                ],
              }),
          }),
        ),
        Effect.provideService(CheckpointStore.CheckpointStore, {
          ...store,
          diffCheckpoints: (input) => {
            diffReads.push(input);
            return store.diffCheckpoints(input);
          },
        }),
      );
      for (const ignoreWhitespace of [false, true]) {
        const gitNumstat = yield* git([
          "diff",
          "--numstat",
          "-z",
          ...(ignoreWhitespace ? ["-w"] : []),
          fromCheckpointRef,
          toCheckpointRef,
        ]);
        assert.strictEqual(
          gitNumstat.stdout,
          `10000\t0\thuge.txt\0` +
            `1\t1\tnew1.txt\0` +
            `1\t1\t\0${oldPath}\0${newPath}\0` +
            (ignoreWhitespace ? "" : "1\t1\tspace.txt\0"),
        );
        const result = yield* query.getFullThreadDiff({
          threadId,
          toTurnCount: 1,
          ignoreWhitespace,
          view: { kind: "files" },
        });
        assert.strictEqual(result.diff, "");
        assert.deepEqual(
          result.files,
          [
            { path: "huge.txt", previousPath: null, additions: 10_000, deletions: 0 },
            { path: newPath, previousPath: oldPath, additions: 1, deletions: 1 },
            { path: "new1.txt", previousPath: null, additions: 1, deletions: 1 },
            ...(ignoreWhitespace
              ? []
              : [{ path: "space.txt", previousPath: null, additions: 1, deletions: 1 }]),
          ].toSorted((left, right) => left.path.localeCompare(right.path)),
        );
      }
      diffReads.length = 0;
      const renamed = yield* query.getTurnDiff({
        threadId,
        fromTurnCount: 0,
        toTurnCount: 1,
        ignoreWhitespace: true,
        view: { kind: "file", path: newPath, previousPath: oldPath },
      });
      const gitPatch = yield* git([
        "diff",
        "--patch",
        "--no-color",
        "--no-ext-diff",
        "--no-textconv",
        "--submodule=short",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "-w",
        fromCheckpointRef,
        toCheckpointRef,
        "--",
        `:(top,literal)${oldPath}`,
        `:(top,literal)${newPath}`,
      ]);
      assert.strictEqual(renamed.diff, gitPatch.stdout);
      assert.include(renamed.diff, "@@ -77,7 +77,7 @@");
      assert.notInclude(renamed.diff, "new1.txt");
      assert.notInclude(renamed.diff, "unsnapshotted worktree change");
      const fullThreadRenamed = yield* query.getFullThreadDiff({
        threadId,
        toTurnCount: 1,
        ignoreWhitespace: true,
        view: { kind: "file", path: newPath, previousPath: oldPath },
      });
      assert.strictEqual(fullThreadRenamed.diff, renamed.diff);
      assert.deepEqual(
        diffReads.map(({ filePaths }) => filePaths),
        [
          [oldPath, newPath],
          [oldPath, newPath],
        ],
      );

      diffReads.length = 0;
      const huge = yield* query.getTurnDiff({
        threadId,
        fromTurnCount: 0,
        toTurnCount: 1,
        view: { kind: "file", path: "huge.txt", previousPath: null },
      });
      assert.include(huge.diff, "@@ -118,3 +118,10003 @@");
      assert.isTrue(huge.diff.endsWith("\n\n[truncated]"));
      assert.isAtMost(Buffer.byteLength(huge.diff), 1024 * 1024);
      assert.deepEqual(
        diffReads.map(({ filePaths }) => filePaths),
        [["huge.txt"]],
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("truncates a storage-cut UTF-8 character without replacement text", () => {
  const prefix = "x".repeat(9_999_985);
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    diffCheckpoints: (input) =>
      Effect.succeed(
        Buffer.from(`${prefix}😀${"x".repeat(9)}😀tail`)
          .subarray(0, input.maxOutputBytes)
          .toString("utf8"),
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.isAtMost(Buffer.byteLength(result.diff), 10_000_000);
    assert.isTrue(result.diff === `${prefix}\n\n[truncated]`);
    // A thread without tracked repositories keeps the payload it always had.
    assert.notProperty(result, "repositories");
  }).pipe(Effect.provide(layer));
});

it.effect("preserves an exact-fit filtered patch across batches without a marker", () => {
  const ownPaths = Array.from({ length: 1_000 }, (_, index) => `src/module-${index}/file.ts`);
  const patches = ["é".repeat(3_000_000), "x".repeat(4_000_000)];
  let patchReads = 0;
  const layer = layerFor({
    projection: Effect.succeed(makeProjection()),
    authoredPaths: new Set(ownPaths),
    diffCheckpoints: (input) =>
      Effect.sync(() =>
        input.format === "numstat"
          ? [...ownPaths, "upstream.ts"].map((path) => `1\t0\t${path}\0`).join("")
          : patches[patchReads++]!,
      ),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.isTrue(result.diff === patches.join(""));
    assert.strictEqual(patchReads, 2);
  }).pipe(Effect.provide(layer));
});

it.effect("adds a patch for each tracked repository that changed in the range", () => {
  const projection = makeProjection();
  const thirdRunId = RunId.make("run:checkpoint-diff-v2:3");
  const repository = (
    name: string,
    cwd: string,
    entries: ReadonlyArray<readonly [ordinal: number, runId: RunId | null]>,
  ) => {
    const id = CheckpointScopeId.make(`scope:checkpoint-diff-v2:${name}`);
    return {
      scope: {
        id,
        runId: firstRunId,
        kind: "manual" as const,
        cwd,
        label: name,
        repositoryPath: cwd,
      },
      checkpoints: entries.map(([ordinalWithinScope, runId]) => ({
        scopeId: id,
        runId,
        ordinalWithinScope,
        appRunOrdinal: null,
        status: "ready" as const,
        ref: CheckpointRef.make(`refs/t3/test/${name}/${ordinalWithinScope}`),
      })),
    };
  };
  const sibling = repository("shared", "/work/shared", [
    [1, null],
    [2, secondRunId],
  ]);
  // Changed in turns 1 and 3; ordinal 2 is turn 3's baseline and must not extend earlier ranges.
  const earlier = repository("earlier", "/work/earlier", [
    [0, null],
    [1, firstRunId],
    [2, null],
    [3, thirdRunId],
  ]);
  // Nothing before the range's end, so there is no patch to make.
  const nested = repository("ui", "/work/app/packages/ui", [[2, secondRunId]]);
  // Became a repository after the range, so the thread's own patch still covers its folder.
  const later = repository("later", "/work/app/packages/later", [
    [2, null],
    [3, thirdRunId],
  ]);
  const diffCheckpoints = vi.fn((input: CheckpointStore.DiffCheckpointsInput) =>
    Effect.succeed(
      input.format === "numstat"
        ? "1\t0\tfile.ts\0"
        : `patch of ${input.cwd} (${input.fromCheckpointRef}..${input.toCheckpointRef})`,
    ),
  );
  const layer = layerFor({
    projection: Effect.succeed({
      runs: [...projection.runs, { id: thirdRunId, ordinal: 3, status: "completed" }],
      checkpointScopes: [
        ...projection.checkpointScopes.map((scope) => ({ ...scope, cwd: "/work/app" })),
        sibling.scope,
        earlier.scope,
        nested.scope,
        later.scope,
      ],
      checkpoints: [
        {
          ...projection.checkpoints[0]!,
          scopeId: firstScopeId,
          runId: firstRunId,
          appRunOrdinal: 1,
          ref: CheckpointRef.make("refs/t3/test/first"),
        },
        ...projection.checkpoints,
        ...sibling.checkpoints,
        ...earlier.checkpoints,
        ...nested.checkpoints,
        ...later.checkpoints,
      ],
    }),
    diffCheckpoints,
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getTurnDiff({ threadId, fromTurnCount: 0, toTurnCount: 2 });
    assert.deepEqual(result.repositories, [
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
      },
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "patch of /work/earlier (refs/t3/test/earlier/0..refs/t3/test/earlier/1)",
      },
    ]);
    // The thread's own patch leaves the folder of the repository inside it alone.
    const threadBaseline = yield* checkpointRefForScopeOrdinal({
      scopeId: firstScopeId,
      ordinalWithinScope: 0,
    });
    assert.strictEqual(result.diff, `patch of /work/app (${threadBaseline}..${secondRef})`);
    assert.deepEqual(
      diffCheckpoints.mock.calls.find(([input]) => input.cwd === "/work/app")?.[0].excludePaths,
      ["packages/ui"],
    );
    diffCheckpoints.mockClear();
    const manifest = yield* query.getTurnDiff({
      threadId,
      fromTurnCount: 0,
      toTurnCount: 2,
      view: { kind: "files" },
    });
    assert.strictEqual(manifest.diff, "");
    assert.deepEqual(manifest.files, [
      { path: "file.ts", previousPath: null, additions: 1, deletions: 0 },
    ]);
    assert.deepEqual(manifest.repositories, [
      {
        name: "shared",
        repositoryPath: "/work/shared",
        relativePath: "../shared",
        diff: "",
        files: [{ path: "file.ts", previousPath: null, additions: 1, deletions: 0 }],
      },
      {
        name: "earlier",
        repositoryPath: "/work/earlier",
        relativePath: "../earlier",
        diff: "",
        files: [{ path: "file.ts", previousPath: null, additions: 1, deletions: 0 }],
      },
    ]);
    assert.isTrue(diffCheckpoints.mock.calls.every(([input]) => input.format === "numstat"));
    assert.deepEqual(
      diffCheckpoints.mock.calls.find(([input]) => input.cwd === "/work/app")?.[0].excludePaths,
      ["packages/ui"],
    );
    diffCheckpoints.mockClear();
    const repositoryFile = yield* query.getTurnDiff({
      threadId,
      fromTurnCount: 0,
      toTurnCount: 2,
      view: {
        kind: "file",
        path: "file.ts",
        previousPath: null,
        repositoryPath: "/work/shared",
      },
    });
    assert.strictEqual(
      repositoryFile.diff,
      "patch of /work/shared (refs/t3/test/shared/1..refs/t3/test/shared/2)",
    );
    assert.deepEqual(
      diffCheckpoints.mock.calls.map(([input]) => ({ cwd: input.cwd, filePaths: input.filePaths })),
      [{ cwd: "/work/shared", filePaths: ["file.ts"] }],
    );
    const turnTwo = yield* query.getTurnDiff({ threadId, fromTurnCount: 1, toTurnCount: 2 });
    assert.deepEqual(
      turnTwo.repositories?.map((entry) => entry.name),
      ["shared"],
    );
  }).pipe(Effect.provide(layer));
});

it.effect("answers a turn in a folder that is not a repository with an empty patch", () => {
  const projection = makeProjection();
  const layer = layerFor({
    projection: Effect.succeed({
      ...projection,
      checkpoints: projection.checkpoints.map((checkpoint) => ({
        ...checkpoint,
        status: "missing" as const,
      })),
    }),
  });
  return Effect.gen(function* () {
    const query = yield* CheckpointDiffQuery.CheckpointDiffQuery;
    const result = yield* query.getFullThreadDiff({ threadId, toTurnCount: 2 });
    assert.strictEqual(result.diff, "");
    assert.isUndefined(result.repositories);
  }).pipe(Effect.provide(layer));
});
