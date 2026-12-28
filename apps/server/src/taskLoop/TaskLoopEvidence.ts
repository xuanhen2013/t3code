// oxlint-disable effecttsgo/node-builtin-import -- Bound reads on an identity-checked, nonblocking file descriptor.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import { TaskLoopError, type TaskLoopDeliveryTarget } from "@t3tools/contracts/taskLoop";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as ProcessRunner from "../processRunner.ts";
import type { WorkspaceBaseline } from "./TaskLoopStore.ts";

const decodePackage = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      scripts: Schema.Record(Schema.String, Schema.Unknown),
    }),
  ),
);

const safeText = (text: string) =>
  text
    .replace(/(https?:\/\/)[^\s/]+@/gi, "$1")
    .replace(/(?:gh[pousr]_|github_pat_|sk-|glpat-|npm_)[\w-]{12,}/gi, "[redacted]")
    .replace(
      /((?:api[_-]?key|token|password|secret|authorization)["']?\s*[:=]\s*)[^\r\n]+/gi,
      "$1[redacted]",
    );

export function boundedText(text: string, limit: number) {
  const buffer = Buffer.from(safeText(text.slice(0, limit)));
  let end = Math.min(buffer.length, limit);
  while (end < buffer.length && end > 0 && (buffer[end]! & 0xc0) === 0x80) end--;
  return buffer.subarray(0, end).toString("utf8");
}

const filePrefix = Effect.fn("TaskLoopEvidence.filePrefix")(function* (
  root: string,
  name: string,
  limit: number,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const file = NodePath.resolve(root, name);
      if (
        NodePath.isAbsolute(name) ||
        name.split(/[\\/]/).some((part) => part.startsWith(".")) ||
        !file.startsWith(root + NodePath.sep) ||
        (await NodeFSP.realpath(file)) !== file
      )
        return "";
      const before = await NodeFSP.lstat(file);
      if (!before.isFile() || before.nlink !== 1) return "";
      const handle = await NodeFSP.open(
        file,
        NodeFS.constants.O_RDONLY |
          (NodeFS.constants.O_NOFOLLOW ?? 0) |
          (NodeFS.constants.O_NONBLOCK ?? 0),
      );
      try {
        const opened = await handle.stat();
        if (
          !opened.isFile() ||
          before.ino !== opened.ino ||
          before.dev !== opened.dev ||
          (await NodeFSP.realpath(file)) !== file
        )
          return "";
        const buffer = Buffer.alloc(limit);
        const { bytesRead } = await handle.read(buffer, 0, limit, 0);
        const bytes = buffer.subarray(0, bytesRead);
        return bytes.includes(0) ? "" : bytes.toString("utf8");
      } finally {
        await handle.close();
      }
    },
    catch: TaskLoopError.redact("workspace_unavailable"),
  }).pipe(Effect.orElseSucceed(() => ""));
});

function parseStatus(status: string): WorkspaceBaseline {
  let head: string | null = null;
  let branch: string | null = null;
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  for (const entry of status.split("\0")) {
    if (entry.startsWith("# branch.oid ")) {
      const oid = entry.slice(13);
      if (oid !== "(initial)") head = oid;
    } else if (entry.startsWith("# branch.head ")) {
      const name = entry.slice(14);
      if (name !== "(detached)") branch = name;
    } else if (entry.startsWith("? ")) untracked.push(entry.slice(2));
    else if (entry.startsWith("1 ") || entry.startsWith("u ")) {
      const file = entry
        .split(" ")
        .slice(entry.startsWith("u ") ? 10 : 8)
        .join(" ");
      if (entry[2] !== ".") staged.push(file);
      if (entry[3] !== ".") unstaged.push(file);
    }
  }
  return { head, branch, staged, unstaged, untracked };
}

export const makeEvidence = Effect.gen(function* () {
  const processes = yield* ProcessRunner.ProcessRunner;
  const git = Effect.fn("TaskLoopEvidence.git")(function* (
    cwd: string,
    args: readonly string[],
    limit = 64 * 1024,
  ) {
    return yield* processes
      .run({
        command: "git",
        cwd,
        shell: false,
        timeout: "5 seconds",
        maxOutputBytes: limit,
        args: [
          "--no-optional-locks",
          "-c",
          "core.fsmonitor=false",
          "-c",
          "core.hooksPath=/dev/null",
          ...args,
        ],
        env: {
          LC_ALL: "C",
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_COMMON_DIR: undefined,
          GIT_INDEX_FILE: undefined,
          GIT_CONFIG_COUNT: "0",
          GIT_TERMINAL_PROMPT: "0",
          GIT_NO_LAZY_FETCH: "1",
          GIT_OPTIONAL_LOCKS: "0",
        },
      })
      .pipe(Effect.mapError(TaskLoopError.redact("workspace_unavailable")));
  });
  const canUseWorktree = Effect.fn("TaskLoopEvidence.canUseWorktree")(function* (root: string) {
    // HEAD:./ also excludes unborn repositories and untracked folders inside a parent repository.
    const check = yield* git(root, [
      "rev-parse",
      "--is-inside-work-tree",
      "--verify",
      "--quiet",
      "HEAD:./",
    ]);
    return check.code === 0 && check.stdout.startsWith("true\n");
  });
  // Resolve from the registered project. Do not run Git or open files at a foreign thread path.
  const worktrees = Effect.fn("TaskLoopEvidence.worktrees")(function* (root: string) {
    const trees = yield* git(root, ["worktree", "list", "--porcelain", "-z"]);
    if (trees.code !== 0 || trees.stdoutInvalidUtf8 || trees.stdoutTruncated)
      return yield* new TaskLoopError({ code: "workspace_unavailable" });
    const prefix = yield* git(root, ["rev-parse", "--show-prefix"]);
    if (prefix.code !== 0 || prefix.stdoutInvalidUtf8 || prefix.stdoutTruncated)
      return yield* new TaskLoopError({ code: "workspace_unavailable" });
    const relative = prefix.stdout.replace(/\r?\n$/, "");
    return trees.stdout.split("\0\0").flatMap((entry) => {
      const [location, ...fields] = entry.split("\0");
      if (!location?.startsWith("worktree ")) return [];
      const branch = fields.find((line) => line.startsWith("branch refs/heads/"));
      return [
        {
          cwd: NodePath.resolve(location.slice(9), relative),
          branch: branch?.slice("branch refs/heads/".length),
        },
      ];
    });
  });
  const ownsWorktree = Effect.fn("TaskLoopEvidence.ownsWorktree")(function* (
    root: string,
    cwd: string,
  ) {
    return root === cwd || (yield* worktrees(root)).some((tree) => tree.cwd === cwd);
  });
  const delivery = Effect.fn("TaskLoopEvidence.delivery")(function* (
    cwd: string,
  ): Effect.fn.Return<TaskLoopDeliveryTarget> {
    const remotes = yield* git(cwd, [
      "config",
      "--local",
      "--get-regexp",
      "^remote\\..*\\.url$",
    ]).pipe(Effect.orElseSucceed(() => null));
    const urls = remotes?.stdout ?? "";
    if (/(?:@|\/\/)(?:[^/\s@]+@)?gitee\.com[/:]/i.test(urls)) return "gitee_push";
    if (/(?:@|\/\/)(?:[^/\s@]+@)?(?:github\.com|gitlab\.[a-z0-9.-]+)[/:]/i.test(urls))
      return "pull_request";
    return "local_commit";
  });
  const baseline = Effect.fn("TaskLoopEvidence.baseline")(function* (cwd: string) {
    const repository = yield* git(cwd, ["rev-parse", "--is-inside-work-tree"]);
    if (repository.code !== 0) {
      if (!repository.stderr.includes("not a git repository"))
        return yield* new TaskLoopError({ code: "workspace_unavailable" });
      return parseStatus("");
    }
    // Even a read-only status can start a clean/process filter selected by .gitattributes.
    const filters = yield* git(cwd, [
      "config",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|process|required)$",
    ]);
    if (
      filters.stdoutTruncated ||
      filters.stdoutInvalidUtf8 ||
      (filters.code !== 0 && filters.code !== 1)
    )
      return yield* new TaskLoopError({ code: "workspace_unavailable" });
    const overrides: string[] = [];
    for (const key of filters.stdout.split("\n").filter(Boolean)) {
      if (!/^filter\.[a-z0-9._-]+\.(clean|process|required)$/i.test(key))
        return yield* new TaskLoopError({ code: "workspace_unavailable" });
      overrides.push("-c", key + "=" + (key.endsWith(".required") ? "false" : ""));
    }
    const result = yield* git(
      cwd,
      [
        ...overrides,
        "status",
        "--porcelain=v2",
        "--branch",
        "-z",
        "--no-renames",
        "--ignore-submodules=all",
        "--untracked-files=all",
      ],
      1024 * 1024,
    );
    if (result.code !== 0 || result.stdoutTruncated || result.stdoutInvalidUtf8)
      return yield* new TaskLoopError({ code: "workspace_unavailable" });
    return parseStatus(result.stdout);
  });
  const collect = Effect.fn("TaskLoopEvidence.collect")(function* (
    cwd: string,
    conversation: string,
    scripts: readonly { readonly name: string }[],
  ) {
    const state = yield* baseline(cwd);
    const packageText = yield* filePrefix(cwd, "package.json", 64 * 1024);
    const names = new Set(scripts.map((script) => script.name));
    if (packageText) {
      const keys = yield* decodePackage(packageText).pipe(
        Effect.map((pkg) => Object.keys(pkg.scripts)),
        Effect.orElseSucceed(() => []),
      );
      for (const key of keys) names.add(key);
    }
    const candidates = new Set<string>();
    for (const match of conversation.matchAll(
      /(?:^|[\s`'"(])(?:\.\/)?([\w-]+(?:\/[\w.-]+)*\.(?:[cm]?[jt]sx?|py|go|rs|java|kt|swift|rb|cpp|h|css|md|vue|svelte))(?=[:#\s`'",.)]|$)/gim,
    )) {
      const name = match[1]!;
      if (name.length <= 300 && !/secret|credential|password|private.key/i.test(name))
        candidates.add(name);
      if (candidates.size >= 6) break;
    }
    const excerpts = [];
    for (const name of candidates) {
      const text = yield* filePrefix(cwd, name, 2048);
      if (text && !text.includes("PRIVATE KEY-----"))
        excerpts.push({ path: name, text: boundedText(text, 2048) });
    }
    const overview = (files: readonly string[]) => ({
      count: files.length,
      paths: files.slice(0, 12).map((file) => boundedText(file, 180)),
    });
    return {
      branch: boundedText(state.branch ?? "", 256),
      head: state.head,
      staged: overview(state.staged),
      unstaged: overview(state.unstaged),
      untracked: overview(state.untracked),
      scripts: [...names].slice(0, 32).map((name) => boundedText(name, 64)),
      excerpts,
    };
  });
  return { baseline, delivery, collect, ownsWorktree, worktrees, canUseWorktree };
});
