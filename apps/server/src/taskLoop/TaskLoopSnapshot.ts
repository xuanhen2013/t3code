// oxlint-disable effecttsgo/node-builtin-import -- Hash regular files through bounded, non-following file descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import * as NodeUtil from "node:util";
import {
  TaskLoopError,
  type TaskLoopCandidateSnapshot,
  type TaskLoopReviewFinding,
  type TaskLoopRun,
  type TaskLoopSubtaskRun,
  type TaskLoopTestProtectionViolation,
} from "@t3tools/contracts/taskLoop";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { giteeRemote, makeEvidence, safeText, type CheckedGit } from "./TaskLoopEvidence.ts";
import { digest } from "./TaskLoopState.ts";
import type { WorkspaceBaseline } from "./TaskLoopStore.ts";

const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const ProtectionManifest = Schema.Struct({
  root: Schema.String,
  prefix: Schema.String,
  head: Schema.String,
  baseSha: Schema.optionalKey(Schema.String),
  sourceModels: Schema.optionalKey(Schema.Array(Schema.String)),
  staged: Schema.optionalKey(
    Schema.Array(Schema.Struct({ path: Schema.String, entry: Schema.String })),
  ),
  branch: Schema.NullOr(Schema.String),
  dirty: Schema.Array(
    Schema.Struct({ path: Schema.String, hash: Schema.String, index: Schema.String }),
  ),
  protectedFiles: Schema.Array(Schema.Struct({ path: Schema.String, hash: Hash })),
  remote: Schema.NullOr(Schema.Struct({ name: Schema.String, urlHash: Hash })),
});
export type ProtectionManifest = typeof ProtectionManifest.Type;

const testFile =
  /(?:^|\/)(?:__tests__|__fixtures__|__snapshots__|tests?|fixtures?|snapshots?|specs?)(?:\/|$)|(?:^|\/)test_[^/]+\.py$|(?:\.test|\.spec|_test|_spec)\.[^/]+$|\.snap$/i;
const gateFile =
  /(?:^|\/)(?:t3\.json|tsconfig[^/]*\.json|\.?(?:oxlint|eslint|biome|vitest|jest|playwright|mocha|prettier|nyc|cypress|vite)(?:rc|\.config|\.workspace)?(?:\.[^/]*)?|\.github\/workflows\/.+|\.gitlab-ci\.ya?ml|\.gitattributes|\.husky\/.+|\.npmrc|pnpm-workspace\.ya?ml)$/i;
const packageFile = /(?:^|\/)package\.json$/;
const checkScript = /(?:^|\/)(?:scripts|tools)\/(?:check|lint|test|typecheck|ci)(?:[._-][^/]*)?$/i;
const excluded = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)/;
const protectedPath = (path: string) =>
  !excluded.test(path) &&
  (testFile.test(path) || gateFile.test(path) || packageFile.test(path) || checkScript.test(path));
const split = (value: string) => value.split("\0").filter(Boolean);
const allChanges = (state: WorkspaceBaseline) => [
  ...new Set([...state.staged, ...state.unstaged, ...state.untracked]),
];
const dirtyPaths = (state: WorkspaceBaseline) =>
  allChanges(state).filter((path) => !excluded.test(path));
const changed = () => new TaskLoopError({ code: "workspace_changed" });
const unavailable = () => new TaskLoopError({ code: "workspace_unavailable" });

const fileFingerprint = (root: string, path: string) =>
  Effect.tryPromise({
    try: async () => {
      const file = NodePath.resolve(root, path);
      if (!file.startsWith(root + NodePath.sep) || excluded.test(path)) throw changed();
      const before = await NodeFSP.lstat(file).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return null;
        throw error;
      });
      if (!before) return "missing";
      if (before.isSymbolicLink()) return "symlink";
      if ((await NodeFSP.realpath(file)) !== file) throw changed();
      if (before.isDirectory()) return "directory";
      if (!before.isFile()) throw changed();
      const handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await handle.stat();
        if (opened.ino !== before.ino || opened.dev !== before.dev || !opened.isFile())
          throw changed();
        const hash = NodeCrypto.createHash("sha256");
        for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
        const after = await handle.stat();
        if (after.ctimeMs !== opened.ctimeMs || after.size !== opened.size) throw changed();
        return hash.digest("hex");
      } finally {
        await handle.close();
      }
    },
    catch: changed,
  });

const indexEntries = Effect.fn("TaskLoopSnapshot.indexEntries")(function* (
  git: CheckedGit,
  index?: string,
) {
  const entries = new Map<string, string>();
  const files = yield* git(["ls-files", "--stage", "-z"], index ? { index } : {});
  for (const entry of split(files.stdout)) {
    const tab = entry.indexOf("\t");
    if (tab < 0 || !entry.slice(0, tab).endsWith(" 0")) return yield* changed();
    entries.set(entry.slice(tab + 1), entry.slice(0, tab));
  }
  return entries;
});

type DiffLine = { line: number; text: string };
interface FileDiff {
  path: string;
  existed: boolean;
  entry: string | null;
  deleted: boolean;
  added: DiffLine[];
  removed: DiffLine[];
  old: Set<number>;
  new: Set<number>;
  renamedTo?: string;
  scriptsChanged?: boolean;
  gatesChanged?: boolean;
}

function parseDiff(path: string, section: string, entry: string | null): FileDiff {
  const file: FileDiff = {
    path,
    existed: !/^new file mode /m.test(section),
    entry,
    deleted: /^deleted file mode /m.test(section),
    added: [],
    removed: [],
    old: new Set(),
    new: new Set(),
  };
  let old = 0,
    next = 0,
    inHunk = false;
  for (const line of section.split("\n")) {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
    if (hunk) {
      old = Number(hunk[1]);
      next = Number(hunk[2]);
      inHunk = true;
    } else if (inHunk && line.startsWith("-")) {
      file.removed.push({ line: old, text: line.slice(1) });
      file.old.add(old++);
    } else if (inHunk && line.startsWith("+")) {
      file.added.push({ line: next, text: line.slice(1) });
      file.new.add(next++);
    } else if (inHunk && line.startsWith(" ")) {
      file.old.add(old++);
      file.new.add(next++);
    }
  }
  return file;
}

export function includesLocation(
  files: readonly FileDiff[],
  finding: Pick<TaskLoopReviewFinding, "path" | "line" | "endLine" | "side">,
) {
  const lines = files.find((file) => file.path === finding.path)?.[finding.side];
  const end = finding.endLine ?? finding.line;
  if (!lines || end < finding.line || end - finding.line >= lines.size) return false;
  for (let i = finding.line; i <= end; i++) if (!lines.has(i)) return false;
  return true;
}

const skipped =
  /(?:\.\s*|\[\s*["'])(?:skip|skipIf|only|todo|runIf)\b|\b(?:xit|xdescribe|xtest|fit|fdescribe)\s*\(|@ts-(?:expect-error|ignore|nocheck)|(?:es|ox)lint-disable/i;
const assertion = /\b(?:expect(?:ation)?|assert\w*)\b|\.to[A-Z]\w*\s*\(/;
const newTest =
  /^\s*(?:(?:it|test|describe|suite)(?:\.\w+)?\s*\(|(?:async\s+)?def test_|func Test|#\[test\]|@Test\b)/;
function additiveTests(file: FileDiff) {
  if (file.removed.length || /(?:__snapshots__|fixtures?|\.snap$)/i.test(file.path)) return false;
  let previous = -1,
    depth = 0,
    sawCase = false;
  const js = /\.[cm]?[jt]sx?$/.test(file.path);
  if (!js) {
    // With -U3 an insertion anywhere except EOF has trailing old context.
    const start = file.added[0]?.line;
    const first = file.added.find(({ text }) => text.trim());
    if (
      !start ||
      !first ||
      !newTest.test(first.text) ||
      [...file.old].some((line) => line >= start) ||
      file.added.some(({ line }, index) => line !== start + index)
    )
      return false;
  }
  for (const { line, text } of file.added) {
    if (line !== previous + 1 && depth !== 0) return false;
    previous = line;
    if (!text.trim()) continue;
    if (
      skipped.test(text) ||
      /\b(?:beforeAll|afterAll|beforeEach|afterEach|process\.exit|jest\.mock|vi\.mock)\b|\/\*|\*\//.test(
        text,
      )
    )
      return false;
    if (js && !depth && !newTest.test(text)) return false;
    if (newTest.test(text)) sawCase = true;
    if (!js) continue;
    const code = text
      .replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|`(?:\\.|[^`\\])*`/g, "")
      .replace(/\/\/.*$/, "");
    for (let i = 0; i < code.length; i++) {
      const token = code[i]!;
      if ("([{".includes(token)) depth++;
      if (")]}".includes(token)) {
        if (--depth < 0 || (depth === 0 && !/^\s*;?\s*$/.test(code.slice(i + 1)))) return false;
      }
    }
  }
  return sawCase && !depth;
}

export function checkTestProtection(
  manifest: ProtectionManifest,
  files: readonly FileDiff[],
  allowedPaths: readonly string[] = [],
  approved: ReadonlyMap<string, string | null> = new Map(),
) {
  const known = new Set(manifest.protectedFiles.map((file) => file.path));
  const violations: TaskLoopTestProtectionViolation[] = [];
  for (const file of files) {
    const { path } = file;
    if (!protectedPath(path) || approved.get(path) === file.entry) continue;
    // A direct review can include a deletion already absent from the index at launch.
    const existing = manifest.baseSha ? file.existed : known.has(path);
    const report = (
      kind: TaskLoopTestProtectionViolation["kind"],
      summary: string,
      at?: DiffLine,
    ) =>
      violations.push({
        id: digest(kind + "\0" + path),
        path,
        kind,
        summary,
        ...(at ? { line: at.line } : {}),
        revertible: existing || !file.deleted,
      });
    const marker = file.added.find(({ text }) => skipped.test(text));
    if (
      allowedPaths.includes(path) &&
      !approved.has(path) &&
      !marker &&
      !(file.deleted && testFile.test(path))
    )
      continue;
    if (checkScript.test(path) && existing) {
      report("modified_check_script", "An existing validation script changed.");
    } else if (packageFile.test(path)) {
      if (file.scriptsChanged) report("modified_check_script", "Project scripts changed.");
      if (file.gatesChanged) report("modified_gate_config", "Validation configuration changed.");
    } else if (gateFile.test(path)) {
      report("modified_gate_config", "Validation or CI configuration changed.");
    } else if (existing && file.deleted) {
      if (file.renamedTo) report("renamed_test", "An existing test was renamed.");
      else report("deleted_test", "An existing test was deleted.");
    } else {
      const removed = file.removed.find(({ text }) => assertion.test(text));
      if (marker) report("skipped_test", "A change can disable tests or checks.", marker);
      else if (existing && removed)
        report("weakened_assertion", "An existing assertion changed.", removed);
      else if (approved.has(path) || (existing && !additiveTests(file)))
        report(
          "modified_existing_test",
          "Existing test or fixture content changed.",
          file.removed[0] ?? file.added[0],
        );
    }
  }
  return violations;
}

const decodePackage = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
      jest: Schema.optionalKey(Schema.Unknown),
      eslintConfig: Schema.optionalKey(Schema.Unknown),
      oxlint: Schema.optionalKey(Schema.Unknown),
      biome: Schema.optionalKey(Schema.Unknown),
      mocha: Schema.optionalKey(Schema.Unknown),
      nyc: Schema.optionalKey(Schema.Unknown),
      ava: Schema.optionalKey(Schema.Unknown),
    }),
  ),
);
const packageConfig = Effect.fn("TaskLoopSnapshot.packageConfig")(function* (
  git: CheckedGit,
  ref: string,
  path: string,
) {
  const result = yield* git(["cat-file", "blob", ref + ":" + path], { limit: 1024 * 1024 });
  const { scripts = {}, ...gates } = yield* decodePackage(result.stdout).pipe(
    Effect.mapError(unavailable),
  );
  return { scripts, gates };
});

export const makeSnapshots = Effect.gen(function* () {
  const evidence = yield* makeEvidence;
  const workflow = yield* GitWorkflow.GitWorkflowService;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const fingerprint = Effect.fn("TaskLoopSnapshot.fingerprint")(function* (
    root: string,
    path: string,
    entry: string | undefined,
  ): Effect.fn.Return<string, TaskLoopError> {
    const hash = yield* fileFingerprint(root, path);
    if (hash !== "directory") return hash;
    if (!entry?.startsWith("160000 ") && !path.endsWith("/")) return yield* changed();
    const cwd = NodePath.resolve(root, path);
    const git = yield* evidence.gitAt(cwd);
    if ((yield* git(["rev-parse", "--show-toplevel"])).stdout.replace(/\r?\n$/, "") !== cwd) {
      if ((yield* fs.readDirectory(cwd).pipe(Effect.mapError(changed))).length)
        return yield* changed();
      return "gitlink:uninitialized";
    }
    const state = yield* evidence.baseline(cwd);
    const entries = yield* indexEntries(git);
    const contents = NodeCrypto.createHash("sha256");
    contents.update(state.head ?? "").update("\0");
    // A second edit can leave both the gitlink and the submodule's dirty flags unchanged.
    for (const file of dirtyPaths(state)) {
      const staged = entries.get(file);
      const working = yield* fingerprint(cwd, file, staged);
      contents
        .update(file)
        .update("\0")
        .update(staged ?? "")
        .update("\0")
        .update(working)
        .update("\0");
    }
    return "gitlink:" + contents.digest("hex");
  });
  const freeze = Effect.fn("TaskLoopSnapshot.freeze")(function* (cwd: string, review = false) {
    const baseline = yield* evidence.baseline(cwd);
    if (!baseline.head) return baseline;
    const root = (yield* (yield* evidence.gitAt(cwd))([
      "rev-parse",
      "--show-toplevel",
    ])).stdout.replace(/\r?\n$/, "");
    const git = yield* evidence.gitAt(root);
    const prefix = NodePath.relative(root, cwd).split(NodePath.sep).join("/");
    const entries = yield* indexEntries(git);
    const initial = new Set(dirtyPaths(baseline));
    const paths = review ? [] : [...initial];
    // In a direct review the user's modified tests are candidates, not trusted fingerprints.
    const tokens = new Set([
      ...paths,
      ...[...entries.keys()].filter((path) => protectedPath(path) && !initial.has(path)),
    ]);
    const files = yield* Effect.forEach(
      tokens,
      (path) =>
        fingerprint(root, path, entries.get(path)).pipe(Effect.map((hash) => ({ path, hash }))),
      { concurrency: 8 },
    );
    const hashes = new Map(files.map(({ path, hash }) => [path, hash]));
    const manifest: ProtectionManifest = {
      root,
      prefix,
      head: baseline.head,
      ...(review
        ? {
            staged: baseline.staged.map((path) => ({ path, entry: entries.get(path) ?? "" })),
          }
        : {}),
      branch: baseline.branch,
      dirty: paths.map((path) => ({
        path,
        hash: hashes.get(path)!,
        index: entries.get(path) ?? "",
      })),
      protectedFiles: files.filter(({ path, hash }) => protectedPath(path) && hash.length === 64),
      remote: yield* giteeRemote(git),
    };
    return { ...baseline, manifest };
  });
  const branchBase = Effect.fn("TaskLoopSnapshot.branchBase")(function* (
    root: string,
    head: string,
  ) {
    const git = yield* evidence.gitAt(root);
    const remote = yield* workflow
      .resolvePrimaryRemoteName(root)
      .pipe(Effect.orElseSucceed(() => null));
    const primary = remote
      ? yield* workflow.resolveDefaultBranchName(root, remote).pipe(Effect.mapError(unavailable))
      : null;
    for (const name of primary ? [primary] : ["main", "master"]) {
      const local = "refs/heads/" + name;
      const refs = remote ? ["refs/remotes/" + remote + "/" + name, local] : [local];
      for (const ref of refs) {
        const tip = (yield* git(
          ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"],
          { missing: true },
        )).stdout.trim();
        if (!tip) continue;
        const base = (yield* git(["merge-base", tip, head], { missing: true })).stdout.trim();
        return base && base !== head ? base : null;
      }
    }
    return null;
  });
  const freezeReview = Effect.fn("TaskLoopSnapshot.freezeReview")(function* (cwd: string) {
    const baseline: WorkspaceBaseline = yield* freeze(cwd, true);
    const manifest = baseline.manifest;
    const working = allChanges(baseline);
    if (!manifest && baseline.branch && !working.length)
      return yield* new TaskLoopError({ code: "no_changes" });
    if (!manifest) return yield* unavailable();
    const { head, root, branch } = manifest;
    const baseSha = working.length ? head : branch ? yield* branchBase(root, head) : null;
    if (!baseSha) return yield* new TaskLoopError({ code: "no_changes" });
    const paths = working.length
      ? working
      : split(
          (yield* (yield* evidence.gitAt(root))([
            "diff",
            "--no-ext-diff",
            "--no-textconv",
            "--no-renames",
            "--ignore-submodules=none",
            "--name-only",
            "-z",
            baseSha,
            head,
            "--",
          ])).stdout,
        );
    if (!paths.length) return yield* new TaskLoopError({ code: "no_changes" });
    return { baseline: { ...baseline, manifest: { ...manifest, baseSha } }, paths };
  });
  const capture = Effect.fn("TaskLoopSnapshot.capture")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
  ) {
    const { root, head, branch, baseSha = head } = manifest;
    const state = yield* evidence.baseline(root);
    if (state.head !== head || state.branch !== branch || run.branch !== branch)
      return yield* changed();
    const git = yield* evidence.gitAt(root);
    const entries = yield* indexEntries(git);
    const dirty = new Set(manifest.dirty.map(({ path }) => path));
    const changes = allChanges(state);
    const paths = changes.filter((path) => !excluded.test(path) && !dirty.has(path));
    if (manifest.prefix && paths.some((path) => !path.startsWith(manifest.prefix + "/")))
      return yield* changed();
    const pathSet = new Set(paths);
    for (const file of manifest.dirty) {
      if (
        (entries.get(file.path) ?? "") !== file.index ||
        (yield* fingerprint(root, file.path, entries.get(file.path))) !== file.hash
      )
        return yield* changed();
    }
    // Flags such as assume-unchanged can hide edits from status. A hidden protected change
    // must not participate in an otherwise green check.
    yield* Effect.forEach(
      manifest.protectedFiles.filter((file) => !dirty.has(file.path) && !pathSet.has(file.path)),
      (file) =>
        fingerprint(root, file.path, entries.get(file.path)).pipe(
          Effect.flatMap((hash) => (hash === file.hash ? Effect.void : Effect.fail(changed()))),
        ),
      { concurrency: 8, discard: true },
    );
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-index-" })
      .pipe(Effect.mapError(unavailable));
    const index = NodePath.join(directory, "index");
    yield* git(["read-tree", head], { index });
    const additions = [...paths];
    if (manifest.baseSha) {
      // A test already changed at launch can become clean after an approved restore.
      // Re-read it into the temporary index so an edit hidden from status cannot pass as clean.
      const trusted = new Set(manifest.protectedFiles.map((file) => file.path));
      for (const path of entries.keys()) {
        if (!pathSet.has(path) && protectedPath(path) && !trusted.has(path)) additions.push(path);
      }
    }
    if (additions.length) {
      if (additions.some((path) => !path.trim() || path.length > 4096)) return yield* unavailable();
      yield* git(["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        index,
        stdin: additions.join("\0") + "\0",
      });
    }
    const treeOid = (yield* git(["write-tree"], { index })).stdout.trim();
    const candidate = yield* indexEntries(git, index);
    const original = new Map(manifest.staged?.map(({ path, entry }) => [path, entry]));
    for (const path of state.staged) {
      if (
        pathSet.has(path) &&
        candidate.get(path) !== entries.get(path) &&
        (entries.get(path) ?? "") !== original.get(path)
      )
        return yield* changed();
    }
    const args = [
      "diff",
      "--no-ext-diff",
      "--no-textconv",
      "--no-color",
      "--no-renames",
      "--ignore-submodules=none",
      "--no-relative",
      "--src-prefix=a/",
      "--dst-prefix=b/",
    ];
    const names = (from: string) =>
      git([...args, "--name-only", "-z", from, treeOid, "--"]).pipe(
        Effect.map((result) => split(result.stdout)),
      );
    const changedPaths = yield* names(baseSha);
    // Review the full branch, but validate and synchronize only edits relative to the frozen HEAD.
    const workingPaths = baseSha === head ? changedPaths : yield* names(head);
    const diffHash = NodeCrypto.createHash("sha256");
    const patch = yield* git([...args, "--full-index", "-U3", baseSha, treeOid, "--"], {
      onStdoutChunk: (chunk) => {
        diffHash.update(chunk);
      },
      truncate: true,
      limit: 128 * 1024,
    });
    const sections = patch.stdout.split(/^diff --git /m).slice(1);
    let reason = patch.stdoutTruncated
      ? "Diff exceeds the review limit."
      : patch.stdoutInvalidUtf8 ||
          patch.stdout.includes("\0") ||
          paths.some((path) => /^(?:120000|160000) /.test(entries.get(path) ?? "")) ||
          changedPaths.some((path) => /^(?:120000|160000) /.test(candidate.get(path) ?? "")) ||
          /^Binary files |^GIT binary patch|^Submodule |^(?:new file mode|old mode|new mode|deleted file mode) (?:120000|160000)/m.test(
            patch.stdout,
          )
        ? "Binary, symbolic link or submodule changes require manual review."
        : (manifest.baseSha && changes.some((path) => excluded.test(path))) ||
            sections.length !== changedPaths.length ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeOid) ||
            workingPaths.length !== paths.length ||
            workingPaths.some((path) => !pathSet.has(path) || dirty.has(path)) ||
            changedPaths.some(
              (path) =>
                !path.trim() ||
                path.length > 4096 ||
                excluded.test(path) ||
                (manifest.prefix && !path.startsWith(manifest.prefix + "/")),
            )
          ? "Inconsistent candidate tree."
          : changedPaths.some((path) =>
                /(?:^|\/)(?:\.env(?:\.|$)|id_rsa|id_ed25519)|\.(?:p12|pem|key)$/i.test(path),
              ) || /-----BEGIN [^\n]*PRIVATE KEY-----/.test(patch.stdout)
            ? "Sensitive file requires manual review."
            : null;
    const files: FileDiff[] = [];
    if (!reason) {
      for (const [i, path] of changedPaths.entries()) {
        const file = parseDiff(path, sections[i]!, candidate.get(path) ?? null);
        if (packageFile.test(path)) {
          const empty = { scripts: {}, gates: {} };
          const old = file.existed
            ? yield* packageConfig(git, baseSha, path).pipe(Effect.orElseSucceed(() => null))
            : empty;
          const next = file.deleted
            ? empty
            : yield* packageConfig(git, treeOid, path).pipe(Effect.orElseSucceed(() => null));
          file.scriptsChanged =
            !old || !next || !NodeUtil.isDeepStrictEqual(old.scripts, next.scripts);
          file.gatesChanged = !NodeUtil.isDeepStrictEqual(old?.gates, next?.gates);
        }
        files.push(file);
      }
      if (files.some((file) => file.deleted && protectedPath(file.path))) {
        const names = split(
          (yield* git([
            ...args,
            "--find-renames",
            "--diff-filter=R",
            "--name-status",
            "-z",
            baseSha,
            treeOid,
            "--",
          ])).stdout,
        );
        for (let i = 0; i < names.length; i += 3) {
          const original = files.find((file) => file.path === names[i + 1]);
          if (original && names[i + 2] && names[i] === "R100") original.renamedTo = names[i + 2]!;
        }
      }
      if (files.some((file) => file.path.includes("\n") || file.path.includes("\r")))
        reason = "Unsupported file name.";
    }
    const snapshot: TaskLoopCandidateSnapshot = {
      id: yield* random.uuidV4(),
      round: run.badge.round,
      baseSha,
      ...(run.reviewOrigin === "branch" ? { matchesHead: !workingPaths.length } : {}),
      headSha: state.head,
      treeOid,
      diffDigest: diffHash.digest("hex"),
      changedPaths,
      truncated: reason !== null,
      incompleteReason: reason,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    };
    return { snapshot, diff: reason ? "" : safeText(patch.stdout), files, workingPaths };
  }, Effect.scoped);

  const verify = Effect.fn("TaskLoopSnapshot.verify")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
  ) {
    const expected = run.latestSnapshot;
    if (!expected || expected.truncated || expected.incompleteReason) return yield* changed();
    const candidate = yield* capture(manifest, run).pipe(Effect.mapError(changed));
    const { snapshot } = candidate;
    if (
      snapshot.truncated ||
      snapshot.treeOid !== expected.treeOid ||
      snapshot.headSha !== expected.headSha ||
      snapshot.baseSha !== expected.baseSha ||
      snapshot.matchesHead !== expected.matchesHead ||
      snapshot.diffDigest !== expected.diffDigest
    )
      return yield* changed();
    return candidate;
  });

  const restore = Effect.fn("TaskLoopSnapshot.restore")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
    paths: readonly string[],
  ) {
    const { files } = yield* verify(manifest, run);
    const selected = new Set(paths);
    for (const file of files) {
      if (selected.has(file.path) && file.renamedTo) selected.add(file.renamedTo);
    }
    const git = yield* evidence.gitAt(manifest.root);
    const staged = (yield* evidence.baseline(manifest.root)).staged.filter((path) =>
      selected.has(path),
    );
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-restore-" })
      .pipe(Effect.mapError(unavailable));
    const index = NodePath.join(directory, "index");
    yield* git(["read-tree", run.latestSnapshot!.treeOid], { index });
    const stdin = [...selected].join("\0") + "\0";
    yield* git(
      [
        "restore",
        "--source=" + (manifest.baseSha ?? manifest.head),
        "--worktree",
        "--pathspec-from-file=-",
        "--pathspec-file-nul",
      ],
      { index, stdin },
    );
    // A developer may already have staged a protected path. Unstage only those paths.
    if (staged.length)
      yield* git(["reset", "-q", manifest.head, "--pathspec-from-file=-", "--pathspec-file-nul"], {
        stdin: staged.join("\0") + "\0",
      });
  }, Effect.scoped);
  // Build each tree from the common commit, never the user's or a developer's index.
  const childTree = Effect.fn("TaskLoopSnapshot.childTree")(function* (
    manifest: ProtectionManifest,
    child: TaskLoopSubtaskRun,
  ) {
    if (!child.worktreePath) return yield* changed();
    const registered = (yield* evidence.worktrees(manifest.root)).find(
      (tree) => tree.branch === child.branch,
    );
    const root = registered?.cwd;
    if (
      !root ||
      root === manifest.root ||
      NodePath.resolve(root, manifest.prefix) !== child.worktreePath ||
      (yield* fs.realPath(root).pipe(Effect.mapError(changed))) !== root
    )
      return yield* changed();
    const state = yield* evidence.baseline(root);
    if (state.head !== manifest.head || state.branch !== child.branch) return yield* changed();
    const git = yield* evidence.gitAt(root);
    if ((yield* git(["rev-parse", "--show-toplevel"])).stdout.trimEnd() !== root)
      return yield* changed();
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-child-" })
      .pipe(Effect.mapError(unavailable));
    const index = NodePath.join(dir, "index");
    yield* git(["read-tree", manifest.head], { index });
    yield* git(["add", "--all", "--", "."], { index });
    const treeOid = (yield* git(["write-tree"], { index })).stdout.trim();
    const paths = split(
      (yield* git([
        "diff",
        "--no-ext-diff",
        "--no-renames",
        "--name-only",
        "-z",
        manifest.head,
        treeOid,
        "--",
      ])).stdout,
    );
    if (state.staged.length) {
      const staged = yield* indexEntries(git);
      const candidate = yield* indexEntries(git, index);
      if (state.staged.some((path) => candidate.get(path) !== staged.get(path)))
        return yield* changed();
    }
    if (paths.some((p) => !p.trim() || p.length > 4096 || /[\r\n]/.test(p)))
      return yield* changed();
    const scopeViolationPaths = paths.filter(
      (path) =>
        !child.fileScopes.some((scope) => {
          const relative = manifest.prefix ? manifest.prefix + "/" + scope : scope;
          return path === relative || path.startsWith(relative + "/");
        }),
    );
    return { root, treeOid, staged: state.staged, changedPaths: paths, scopeViolationPaths };
  }, Effect.scoped);

  const mergeChildren = Effect.fn("TaskLoopSnapshot.mergeChildren")(function* (
    manifest: ProtectionManifest,
    children: readonly TaskLoopSubtaskRun[],
  ) {
    const git = yield* evidence.gitAt(manifest.root);
    let treeOid = children[0]?.treeOid;
    if (!treeOid || children.length < 2 || children.length > 3) return yield* changed();
    const conflicts = new Set<string>();
    for (const child of children.slice(1)) {
      if (!child.treeOid) return yield* changed();
      const result = yield* git(
        [
          "-c",
          "merge.directoryRenames=conflict",
          "merge-tree",
          "--write-tree",
          "--name-only",
          "--no-messages",
          "-z",
          "--merge-base=" + manifest.head,
          treeOid,
          child.treeOid,
        ],
        { missing: true },
      );
      const [merged, ...paths] = split(result.stdout);
      if (!merged || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(merged)) return yield* changed();
      if (result.code === 1) {
        for (const path of paths.length ? paths : child.changedPaths) conflicts.add(path);
        if (!conflicts.size) return yield* changed();
      }
      treeOid = merged;
    }
    return { treeOid, conflicts: [...conflicts] };
  });

  // Two-tree checkout refuses local changes. Leave the real index at base so capture
  // and test protection see exactly the same diff as a single developer's edits.
  const integrate = Effect.fn("TaskLoopSnapshot.integrate")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
    treeOid: string,
  ) {
    const git = yield* evidence.gitAt(manifest.root);
    const before = yield* capture(manifest, run);
    if (before.snapshot.treeOid === treeOid && run.integratedTreeOid === treeOid) return;
    if (
      before.snapshot.changedPaths.length ||
      manifest.dirty.length ||
      (yield* git(["ls-files", "--others", "-z"])).stdout
    )
      return yield* changed();
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-merge-" })
      .pipe(Effect.mapError(unavailable));
    const index = NodePath.join(dir, "index");
    yield* git(["read-tree", manifest.head], { index });
    yield* git(["update-index", "--refresh"], { index });
    yield* git(["read-tree", "-m", "-u", manifest.head, treeOid], { index });
    if ((yield* capture(manifest, run)).snapshot.treeOid !== treeOid) return yield* changed();
  }, Effect.scoped);

  const releaseChild = Effect.fn("TaskLoopSnapshot.releaseChild")(function* (
    manifest: ProtectionManifest,
    child: TaskLoopSubtaskRun,
  ) {
    if (!child.treeOid || !child.worktreePath) return;
    const { root, treeOid, staged } = yield* childTree(manifest, child);
    if (treeOid !== child.treeOid) return;
    const git = yield* evidence.gitAt(root);
    const dir = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-release-" })
      .pipe(Effect.mapError(unavailable));
    const index = NodePath.join(dir, "index");
    yield* git(["read-tree", treeOid], { index });
    if ((yield* git(["ls-files", "--others", "-z"], { index })).stdout) return;
    yield* git(["update-index", "--refresh"], { index });
    yield* git(["read-tree", "-m", "-u", treeOid, manifest.head], { index });
    // Only the disposable child's index can contain staged files. childTree verified
    // every staged entry against the merged tree before this checkout was restored.
    if (staged.length)
      yield* git(["reset", "-q", manifest.head, "--pathspec-from-file=-", "--pathspec-file-nul"], {
        stdin: staged.join("\0") + "\0",
      });
    const owner = yield* evidence.gitAt(manifest.root);
    yield* owner(["worktree", "remove", "--", root]);
    yield* owner(["update-ref", "-d", "refs/heads/" + child.branch, manifest.head]);
  }, Effect.scoped);
  return {
    freeze,
    freezeReview,
    capture,
    verify,
    restore,
    childTree,
    mergeChildren,
    integrate,
    releaseChild,
    gitAt: evidence.gitAt,
  };
});
