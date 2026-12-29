// oxlint-disable effecttsgo/node-builtin-import -- Hash regular files through bounded, non-following file descriptors.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import {
  TaskLoopError,
  type TaskLoopCandidateSnapshot,
  type TaskLoopReviewFinding,
  type TaskLoopRun,
  type TaskLoopTestProtectionViolation,
} from "@t3tools/contracts/taskLoop";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { makeEvidence, safeText } from "./TaskLoopEvidence.ts";
import { digest } from "./TaskLoopState.ts";
import type { WorkspaceBaseline } from "./TaskLoopStore.ts";

const Hash = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const ProtectionManifest = Schema.Struct({
  root: Schema.String,
  prefix: Schema.String,
  head: Schema.String,
  branch: Schema.NullOr(Schema.String),
  dirty: Schema.Array(
    Schema.Struct({ path: Schema.String, hash: Schema.String, index: Schema.String }),
  ),
  protectedFiles: Schema.Array(Schema.Struct({ path: Schema.String, hash: Hash })),
  remote: Schema.NullOr(Schema.Struct({ name: Schema.String, urlHash: Hash })),
});
export type ProtectionManifest = typeof ProtectionManifest.Type;
export type CheckedGit = Effect.Success<ReturnType<Effect.Success<typeof makeEvidence>["gitAt"]>>;

const testFile =
  /(?:^|\/)(?:__tests__|__fixtures__|__snapshots__|tests?|fixtures?|snapshots?|specs?)(?:\/|$)|(?:^|\/)test_[^/]+\.py$|(?:\.test|\.spec|_test|_spec)\.[^/]+$|\.snap$/i;
const gateFile =
  /(?:^|\/)(?:tsconfig[^/]*\.json|\.?(?:oxlint|eslint|biome|vitest|jest|playwright|mocha|prettier|nyc|cypress|vite)(?:rc|\.config|\.workspace)?(?:\.[^/]*)?|\.github\/workflows\/.+|\.gitlab-ci\.ya?ml|\.gitattributes|\.husky\/.+|\.npmrc|pnpm-workspace\.ya?ml)$/i;
const packageFile = /(?:^|\/)package\.json$/;
const checkScript = /(?:^|\/)(?:scripts|tools)\/(?:check|lint|test|typecheck|ci)(?:[._-][^/]*)?$/i;
const excluded = /(?:^|\/)(?:\.git|node_modules)(?:\/|$)/;
const protectedPath = (path: string) =>
  !excluded.test(path) &&
  (testFile.test(path) || gateFile.test(path) || packageFile.test(path) || checkScript.test(path));
const split = (value: string) => value.split("\0").filter(Boolean);
const dirtyPaths = (state: WorkspaceBaseline) =>
  [...new Set([...state.staged, ...state.unstaged, ...state.untracked])].filter(
    (path) => !excluded.test(path),
  );
const changed = () => new TaskLoopError({ code: "workspace_changed" });
const unavailable = () => new TaskLoopError({ code: "workspace_unavailable" });

const fingerprint = (root: string, path: string) =>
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
      if (!before.isFile() || (await NodeFSP.realpath(file)) !== file) throw changed();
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

export const giteeRemote = Effect.fn("TaskLoopSnapshot.giteeRemote")(function* (git: CheckedGit) {
  const remotes = (yield* git(["remote"])).stdout
    .split("\n")
    .filter((s) => /^[a-zA-Z0-9][\w.-]*$/.test(s));
  const matches = [];
  for (const name of remotes) {
    const urls = (yield* git(["remote", "get-url", "--push", "--all", name])).stdout
      .trimEnd()
      .split("\n");
    const url = urls[0];
    if (
      urls.length === 1 &&
      url &&
      /^(?:(?:https|ssh):\/\/(?:git@)?gitee\.com(?::\d+)?\/|git@gitee\.com:)[\w.-]+\/[\w.-]+\/?$/i.test(
        url,
      )
    )
      matches.push({ name, urlHash: digest(url) });
  }
  return matches.length === 1 ? matches[0]! : null;
});

type DiffLine = { line: number; text: string };
interface FileDiff {
  path: string;
  deleted: boolean;
  added: DiffLine[];
  removed: DiffLine[];
  old: Set<number>;
  new: Set<number>;
  renamedTo?: string;
  scriptsChanged?: boolean;
}

function parseDiff(path: string, section: string): FileDiff {
  const file: FileDiff = {
    path,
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
    if (!depth && !newTest.test(text) && (js || !/^\s/.test(text))) return false;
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
) {
  const known = new Set(manifest.protectedFiles.map((file) => file.path));
  const violations: TaskLoopTestProtectionViolation[] = [];
  for (const file of files) {
    const { path } = file;
    if (!protectedPath(path) || allowedPaths.includes(path)) continue;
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
        revertible: known.has(path) || !file.deleted,
      });
    if (checkScript.test(path) && known.has(path)) {
      report("modified_check_script", "An existing validation script changed.");
    } else if (packageFile.test(path)) {
      if (file.scriptsChanged) report("modified_check_script", "Project scripts changed.");
    } else if (gateFile.test(path)) {
      report("modified_gate_config", "Validation or CI configuration changed.");
    } else if (known.has(path) && file.deleted) {
      if (file.renamedTo) report("renamed_test", "An existing test was renamed.");
      else report("deleted_test", "An existing test was deleted.");
    } else {
      const marker = file.added.find(({ text }) => skipped.test(text));
      const removed = file.removed.find(({ text }) => assertion.test(text));
      if (marker) report("skipped_test", "A change can disable tests or checks.", marker);
      else if (known.has(path) && removed)
        report("weakened_assertion", "An existing assertion changed.", removed);
      else if (known.has(path) && !additiveTests(file))
        report(
          "modified_existing_test",
          "Existing test or fixture content changed.",
          file.removed[0] ?? file.added[0],
        );
    }
  }
  return violations;
}

const decodeScripts = Schema.decodeUnknownEffect(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
);
const scripts = Effect.fn("TaskLoopSnapshot.scripts")(function* (
  git: CheckedGit,
  ref: string,
  path: string,
) {
  const result = yield* git(["cat-file", "blob", ref + ":" + path], { limit: 1024 * 1024 });
  const pkg = yield* decodeScripts(result.stdout).pipe(Effect.mapError(unavailable));
  return Object.entries(pkg.scripts ?? {}).sort(([a], [b]) => a.localeCompare(b));
});

export const makeSnapshots = Effect.gen(function* () {
  const evidence = yield* makeEvidence;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const freeze = Effect.fn("TaskLoopSnapshot.freeze")(function* (cwd: string) {
    const baseline = yield* evidence.baseline(cwd);
    if (!baseline.head) return baseline;
    const root = (yield* (yield* evidence.gitAt(cwd))([
      "rev-parse",
      "--show-toplevel",
    ])).stdout.replace(/\r?\n$/, "");
    const git = yield* evidence.gitAt(root);
    const prefix = NodePath.relative(root, cwd).split(NodePath.sep).join("/");
    const entries = yield* indexEntries(git);
    const paths = dirtyPaths(baseline);
    const tokens = new Set([...paths, ...[...entries.keys()].filter(protectedPath)]);
    const files = yield* Effect.forEach(
      tokens,
      (path) => fingerprint(root, path).pipe(Effect.map((hash) => ({ path, hash }))),
      { concurrency: 8 },
    );
    const hashes = new Map(files.map(({ path, hash }) => [path, hash]));
    const manifest: ProtectionManifest = {
      root,
      prefix,
      head: baseline.head,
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
  const capture = Effect.fn("TaskLoopSnapshot.capture")(function* (
    manifest: ProtectionManifest,
    run: TaskLoopRun,
  ) {
    const { root, head, branch } = manifest;
    const state = yield* evidence.baseline(root);
    if (state.head !== head || state.branch !== branch || run.branch !== branch)
      return yield* changed();
    const git = yield* evidence.gitAt(root);
    const entries = yield* indexEntries(git);
    const dirty = new Set(manifest.dirty.map(({ path }) => path));
    const paths = dirtyPaths(state).filter((path) => !dirty.has(path));
    if (manifest.prefix && paths.some((path) => !path.startsWith(manifest.prefix + "/")))
      return yield* changed();
    const pathSet = new Set(paths);
    for (const file of manifest.dirty) {
      if (
        (entries.get(file.path) ?? "") !== file.index ||
        (yield* fingerprint(root, file.path)) !== file.hash
      )
        return yield* changed();
    }
    // Flags such as assume-unchanged can hide edits from status. A hidden protected change
    // must not participate in an otherwise green check.
    yield* Effect.forEach(
      manifest.protectedFiles.filter((file) => !dirty.has(file.path) && !pathSet.has(file.path)),
      (file) =>
        fingerprint(root, file.path).pipe(
          Effect.flatMap((hash) => (hash === file.hash ? Effect.void : Effect.fail(changed()))),
        ),
      { concurrency: 8, discard: true },
    );
    const directory = yield* fs
      .makeTempDirectoryScoped({ prefix: "t3-loop-index-" })
      .pipe(Effect.mapError(unavailable));
    const index = NodePath.join(directory, "index");
    yield* git(["read-tree", head], { index });
    if (paths.length) {
      if (paths.some((path) => !path.trim() || path.length > 4096)) return yield* unavailable();
      yield* git(["add", "--all", "--pathspec-from-file=-", "--pathspec-file-nul"], {
        index,
        stdin: paths.join("\0") + "\0",
      });
    }
    const treeOid = (yield* git(["write-tree"], { index })).stdout.trim();
    const candidate = yield* indexEntries(git, index);
    for (const path of state.staged) {
      if (pathSet.has(path) && candidate.get(path) !== entries.get(path)) return yield* changed();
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
    const changedPaths = split(
      (yield* git([...args, "--name-only", "-z", head, treeOid, "--"])).stdout,
    );
    const diffHash = NodeCrypto.createHash("sha256");
    const patch = yield* git([...args, "--full-index", "-U3", head, treeOid, "--"], {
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
          changedPaths.some((path) => /^(?:120000|160000) /.test(candidate.get(path) ?? "")) ||
          /^Binary files |^GIT binary patch|^Submodule |^(?:new file mode|old mode|new mode|deleted file mode) (?:120000|160000)/m.test(
            patch.stdout,
          )
        ? "Binary, symbolic link or submodule changes require manual review."
        : sections.length !== changedPaths.length ||
            !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeOid) ||
            changedPaths.length !== paths.length ||
            changedPaths.some((path) => !pathSet.has(path) || dirty.has(path))
          ? "Inconsistent candidate tree."
          : changedPaths.some((path) =>
                /(?:^|\/)(?:\.env(?:\.|$)|id_rsa|id_ed25519)|\.(?:p12|pem|key)$/i.test(path),
              ) || /-----BEGIN [^\n]*PRIVATE KEY-----/.test(patch.stdout)
            ? "Sensitive file requires manual review."
            : null;
    const files: FileDiff[] = [];
    if (!reason) {
      for (const [i, path] of changedPaths.entries()) {
        const file = parseDiff(path, sections[i]!);
        if (packageFile.test(path)) {
          const old = manifest.protectedFiles.some((item) => item.path === path)
            ? yield* scripts(git, head, path).pipe(Effect.orElseSucceed(() => null))
            : [];
          const next = file.deleted
            ? []
            : yield* scripts(git, treeOid, path).pipe(Effect.orElseSucceed(() => null));
          file.scriptsChanged =
            !old ||
            !next ||
            old.length !== next.length ||
            old.some(([key, value], i) => next[i]?.[0] !== key || next[i]?.[1] !== value);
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
            head,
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
      baseSha: head,
      headSha: state.head,
      treeOid,
      diffDigest: diffHash.digest("hex"),
      changedPaths,
      truncated: reason !== null,
      incompleteReason: reason,
      createdAt: DateTime.formatIso(yield* DateTime.now),
    };
    return { snapshot, diff: reason ? "" : safeText(patch.stdout), files };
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
        "--source=" + manifest.head,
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
  return { freeze, capture, verify, restore, gitAt: evidence.gitAt };
});
