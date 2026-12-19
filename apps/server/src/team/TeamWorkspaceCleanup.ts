import * as Path from "effect/Path";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import {
  dirtyFiles,
  freezeCheckout,
  git,
  gitResult,
  type FrozenCheckout,
} from "./TeamGitSnapshot.ts";

export const cleanupWorkspace = Effect.fn("TeamWorkspaceCleanup.cleanupWorkspace")(
  function* <E, R>(input: {
    readonly checkout: FrozenCheckout;
    readonly worktreePath: string;
    readonly ownedRoot: string;
    readonly archived: boolean;
    readonly assertCheckoutIdle: (cwd: string) => Effect.Effect<unknown, E, R>;
  }) {
    if (!input.archived) return false;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.realPath(input.ownedRoot);
    const cwd = yield* fs.realPath(input.worktreePath);
    const relative = path.relative(root, cwd);
    if (
      !relative ||
      relative.startsWith("..") ||
      path.isAbsolute(relative) ||
      cwd === input.checkout.parentCheckoutPath
    )
      return false;
    return yield* withWorkspaceLease(
      cwd,
      Effect.gen(function* () {
        yield* input.assertCheckoutIdle(cwd);
        const actual = yield* freezeCheckout(cwd);
        if (
          actual.branch !== "HEAD" ||
          actual.parentCheckoutPath !== cwd ||
          actual.canonicalRepoRoot !== input.checkout.canonicalRepoRoot ||
          (yield* dirtyFiles(cwd, true)).length ||
          (yield* gitResult(cwd, ["rev-parse", "--quiet", "--verify", "MERGE_HEAD"])).code !== 1
        )
          return false;
        yield* git(input.checkout.parentCheckoutPath, ["worktree", "remove", "--", cwd]);
        return true;
      }),
    );
  },
  Effect.orElseSucceed(() => false),
);
