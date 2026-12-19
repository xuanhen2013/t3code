import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { withWorkspaceLease, withWorktreeRegistration } from "../workspace/workspaceLease.ts";
import {
  dirtyFiles,
  filesOf,
  freezeCheckout,
  git,
  gitResult,
  type FrozenCheckout,
} from "./TeamGitSnapshot.ts";

const quoteAlternate = Schema.encodeEffect(Schema.fromJsonString(Schema.String));

// Bind reclamation to all three Git views. Ignored output is invisible to a normal
// status check and must be accounted for before removing even a clean worktree.
export const contentStamp = Effect.fn("TeamWorkspaceCleanup.contentStamp")(function* (
  cwd: string,
  managedOutput = false,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const dir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dispose-" });
  // Fingerprinting ignored build output must not copy its contents into the
  // parent's object database. Read existing objects through an alternate.
  const objects = path.join(dir, "objects");
  yield* fs.makeDirectory(objects);
  const env = {
    GIT_INDEX_FILE: path.join(dir, "index"),
    GIT_OBJECT_DIRECTORY: objects,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: yield* quoteAlternate(
      yield* git(cwd, ["rev-parse", "--path-format=absolute", "--git-path", "objects"]),
    ),
  };
  const head = yield* git(cwd, ["rev-parse", "HEAD"]);
  // write-tree also updates cache-tree metadata, so read the worker's index
  // through a private copy rather than pointing it at ephemeral objects.
  const sourceIndex = path.join(dir, "source-index");
  const actualIndex = yield* git(cwd, [
    "rev-parse",
    "--path-format=absolute",
    "--git-path",
    "index",
  ]);
  if (yield* fs.exists(actualIndex)) yield* fs.copyFile(actualIndex, sourceIndex);
  const index = yield* git(cwd, ["write-tree"], { ...env, GIT_INDEX_FILE: sourceIndex });
  yield* git(cwd, ["read-tree", index], env);
  yield* git(cwd, ["add", "-A", "--", "."], env);
  const tree = yield* git(cwd, ["write-tree"], env);
  const ignored = filesOf(
    yield* git(cwd, ["ls-files", "--others", "--ignored", "--exclude-standard", "-z"]),
  );
  if (ignored.length && !managedOutput) return { head, index, tree, all: "unsealed" };
  if (ignored.length) yield* git(cwd, ["add", "-f", "-A", "--", "."], env);
  // A gitlink records only the nested HEAD, not its local files. A populated
  // nested checkout can therefore never be reclaimed by this tree comparison.
  for (const entry of filesOf(yield* git(cwd, ["ls-files", "--stage", "-z"], env))) {
    if (
      entry.startsWith("160000 ") &&
      (yield* fs.exists(path.join(cwd, entry.slice(entry.indexOf("\t") + 1), ".git")))
    )
      return { head, index, tree, all: "unsealed" };
  }
  const all = yield* git(cwd, ["write-tree"], env);
  return { head, index, tree, all };
}, Effect.scoped);

export const cleanupWorkspace = Effect.fn("TeamWorkspaceCleanup.cleanupWorkspace")(
  function* <E, R>(input: {
    readonly checkout: FrozenCheckout;
    readonly worktreePath: string;
    readonly ownedRoot: string;
    readonly archived: boolean;
    readonly expectedHead?: string | undefined;
    readonly sealed?: Effect.Success<ReturnType<typeof contentStamp>> | undefined;
    readonly assertCheckoutIdle: (cwd: string) => Effect.Effect<unknown, E, R>;
  }) {
    if (!input.archived) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(input.ownedRoot);
    const cwd = yield* fs.realPath(input.worktreePath);
    const relative = path.relative(root, cwd);
    if (
      root !== input.ownedRoot ||
      cwd !== input.worktreePath ||
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      cwd === input.checkout.parentCheckoutPath
    )
      return false;
    return yield* withWorkspaceLease(
      cwd,
      withWorktreeRegistration(
        input.checkout.canonicalRepoRoot,
        Effect.gen(function* () {
          yield* input.assertCheckoutIdle(cwd);
          const actual = yield* freezeCheckout(cwd);
          if (
            actual.branch !== "HEAD" ||
            actual.parentCheckoutPath !== cwd ||
            actual.canonicalRepoRoot !== input.checkout.canonicalRepoRoot ||
            (!input.sealed && input.expectedHead && actual.baseHeadSha !== input.expectedHead) ||
            (!input.sealed && (yield* dirtyFiles(cwd, true)).length) ||
            (yield* gitResult(cwd, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])).code !== 1
          )
            return false;
          if (input.sealed) {
            const { head, index, tree, all } = input.sealed;
            if (all === "unsealed") return false;
            const observed = yield* contentStamp(cwd, all !== tree);
            if (
              head !== observed.head ||
              index !== observed.index ||
              tree !== observed.tree ||
              all !== observed.all
            )
              return false;
          }
          yield* git(input.checkout.parentCheckoutPath, [
            "worktree",
            "remove",
            ...(input.sealed ? ["--force"] : []),
            "--",
            cwd,
          ]);
          return true;
        }),
      ),
    );
  },
  Effect.orElseSucceed(() => false),
);
