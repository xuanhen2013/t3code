import {
  TeamArtifactKind,
  type TeamReadArtifactInput,
  type TeamReadArtifactResult,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as ServerConfig from "../config.ts";

export class TeamArtifactError extends Schema.TaggedError<TeamArtifactError>()(
  "TeamArtifactError",
  {
    reason: Schema.Literals(["unsafe_path", "invalid_range", "not_found", "immutable", "io"]),
    cause: Schema.optionalKey(Schema.Defect()),
  },
) {
  override get message() {
    return `Team artifact operation failed (${this.reason}).`;
  }
}

type ArtifactRef = Pick<TeamReadArtifactInput, "teamId" | "artifactId">;
type ArtifactText = ArtifactRef & { readonly text: string };
type Page = Effect.Effect<TeamReadArtifactResult, TeamArtifactError>;

export class TeamArtifacts extends Context.Service<
  TeamArtifacts,
  {
    readonly write: (
      input: ArtifactText & { readonly kind: TeamArtifactKind },
    ) => Effect.Effect<number, TeamArtifactError>;
    readonly append: (input: ArtifactText) => Effect.Effect<number, TeamArtifactError>;
    readonly read: (input: TeamReadArtifactInput) => Page;
    readonly tail: (input: Omit<TeamReadArtifactInput, "byteOffset">) => Page;
  }
>()("t3/team/TeamArtifacts") {}

const safeComponent = (value: string) =>
  /^[a-z0-9][a-z0-9_.-]{0,127}$/i.test(value) &&
  !value.endsWith(".") &&
  !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value);
const isKind = Schema.is(TeamArtifactKind);
const isArtifactError = Schema.is(TeamArtifactError);
const singleFile = (info: FileSystem.File.Info) =>
  info.type === "File" && Option.getOrElse(info.nlink, () => 1n) === 1n;
const sameFile = (a: FileSystem.File.Info, b: FileSystem.File.Info) =>
  a.dev === b.dev && Option.getOrUndefined(a.ino) === Option.getOrUndefined(b.ino);
const artifactError = (cause: unknown) =>
  isArtifactError(cause) ? cause : new TeamArtifactError({ reason: "io", cause });

export const make = Effect.gen(function* () {
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.realPath(stateDir);
  const noFollow = path.sep === "/";
  const encoder = new TextEncoder();

  const artifactPath = Effect.fn("TeamArtifacts.path")(function* (
    { teamId, artifactId }: ArtifactRef,
    kind: TeamArtifactKind | "index",
    create: boolean,
  ) {
    if (!safeComponent(teamId) || !safeComponent(artifactId) || (kind !== "index" && !isKind(kind)))
      return yield* new TeamArtifactError({ reason: "unsafe_path" });
    let directory = root;
    for (const component of ["team-runs", "artifacts", teamId, kind]) {
      directory = path.join(directory, component);
      // Check each parent before creating its child, including on the first write.
      if (create) yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
      if ((yield* fs.lstat(directory)).type !== "Directory")
        return yield* new TeamArtifactError({ reason: "unsafe_path" });
    }
    return path.join(directory, artifactId);
  });

  const openExisting = Effect.fn("TeamArtifacts.openExisting")(function* (
    ref: ArtifactRef,
    flag: "r" | "a",
  ) {
    const index = yield* artifactPath(ref, "index", false);
    const info = yield* fs.lstat(index);
    if (!singleFile(info) || info.size > 16n)
      return yield* new TeamArtifactError({ reason: "unsafe_path" });
    const manifest = yield* fs.open(index, { flag: "r", noFollow });
    if (!sameFile(info, yield* manifest.stat))
      return yield* new TeamArtifactError({ reason: "unsafe_path" });
    const bytes = new Uint8Array(Number(info.size));
    const size = yield* manifest.read(bytes);
    const kind = new TextDecoder().decode(bytes.subarray(0, size));
    if (!isKind(kind)) return yield* new TeamArtifactError({ reason: "not_found" });
    if (flag === "a" && kind !== "gates")
      return yield* new TeamArtifactError({ reason: "immutable" });
    const filePath = yield* artifactPath(ref, kind, false);
    const before = yield* fs.lstat(filePath);
    if (!singleFile(before)) return yield* new TeamArtifactError({ reason: "unsafe_path" });
    const file = yield* fs.open(filePath, { flag, noFollow });
    const opened = yield* file.stat;
    if (
      !singleFile(opened) ||
      !sameFile(opened, before) ||
      (yield* fs.realPath(filePath)) !== filePath
    )
      return yield* new TeamArtifactError({ reason: "unsafe_path" });
    return { file, kind, totalBytes: Number(opened.size) };
  });

  const write: TeamArtifacts["Service"]["write"] = Effect.fn("TeamArtifacts.write")(
    function* (input) {
      const filePath = yield* artifactPath(input, input.kind, true);
      const file = yield* fs.open(filePath, { flag: "wx", mode: 0o600, noFollow });
      const created = yield* file.stat;
      const content = encoder.encode(input.text);
      const removeCreated = Effect.gen(function* () {
        if (
          (yield* fs.realPath(filePath)) === filePath &&
          sameFile(created, yield* fs.lstat(filePath))
        )
          yield* fs.remove(filePath);
      });
      yield* Effect.gen(function* () {
        if ((yield* fs.realPath(filePath)) !== filePath || !singleFile(created))
          return yield* new TeamArtifactError({ reason: "unsafe_path" });
        yield* file.writeAll(content);
        const index = yield* artifactPath(input, "index", true);
        const manifest = yield* fs.open(index, { flag: "wx", mode: 0o600, noFollow });
        yield* manifest.writeAll(encoder.encode(input.kind));
      }).pipe(Effect.onError(() => Effect.ignore(removeCreated)));
      return content.byteLength;
    },
    Effect.scoped,
    Effect.mapError(artifactError),
  );

  const append: TeamArtifacts["Service"]["append"] = Effect.fn("TeamArtifacts.append")(
    function* (input) {
      const { file } = yield* openExisting(input, "a");
      yield* file.writeAll(encoder.encode(input.text));
      return Number((yield* file.stat).size);
    },
    Effect.scoped,
    Effect.mapError(artifactError),
  );

  const page = Effect.fn("TeamArtifacts.page")(
    function* (input: TeamReadArtifactInput, tail: boolean) {
      const { teamId, artifactId, byteOffset = 0, byteLimit = 64 * 1024 } = input;
      if (
        !Number.isSafeInteger(byteOffset) ||
        byteOffset < 0 ||
        !Number.isSafeInteger(byteLimit) ||
        byteLimit < 1
      )
        return yield* new TeamArtifactError({ reason: "invalid_range" });
      const { file, kind, totalBytes } = yield* openExisting(input, "r");
      const limit = Math.min(byteLimit, 256 * 1024);
      const offset = tail ? Math.max(0, totalBytes - limit) : Math.min(byteOffset, totalBytes);
      // One byte of lookahead tells us whether a page would split a UTF-8 code point.
      const buffer = new Uint8Array(Math.min(totalBytes - offset, limit + 1));
      let count = 0;
      while (count < buffer.length) {
        const n = yield* file.read(buffer.subarray(count), { position: BigInt(offset + count) });
        if (n === 0) break;
        count += n;
      }
      const page = utf8Page(buffer, count, limit, offset, totalBytes, tail);
      if (!page) return yield* new TeamArtifactError({ reason: "invalid_range" });
      return { teamId, artifactId, kind, ...page };
    },
    Effect.scoped,
    Effect.mapError(artifactError),
  );
  return TeamArtifacts.of({
    write,
    append,
    read: Effect.fn("TeamArtifacts.read")((input) => page(input, false)),
    tail: Effect.fn("TeamArtifacts.tail")((input) => page(input, true)),
  });
});

export const layer = Layer.effect(TeamArtifacts, make);

export function utf8Page(
  buffer: Uint8Array,
  count: number,
  limit: number,
  offset: number,
  totalBytes: number,
  tail = false,
) {
  const continuation = (index: number) => ((buffer[index] ?? 0) & 0xc0) === 0x80;
  let start = 0;
  while (start < count && continuation(start)) start++;
  let end = Math.min(count, limit);
  while (end > start && end < count && continuation(end)) end--;
  if (start > end || (!tail && end === 0 && offset < totalBytes)) return null;
  const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(buffer.subarray(start, end));
  return {
    text,
    byteOffset: offset + start,
    nextByteOffset: offset + end,
    totalBytes,
    eof: offset + end === totalBytes,
  };
}
