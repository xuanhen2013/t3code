import * as Schema from "effect/Schema";
import { NodeId, NonNegativeInt, ThreadId, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { ProviderDriverKind } from "./providerInstance.ts";

export const MemoryBlock = Schema.Struct({
  id: Schema.String,
  text: Schema.String,
  author: Schema.String,
  authorDriverKind: Schema.optionalKey(ProviderDriverKind),
  createdAt: Schema.DateTimeUtc,
  sourceThreadId: Schema.optionalKey(ThreadId),
  sourceTaskId: Schema.optionalKey(NodeId),
  revision: NonNegativeInt,
});
export type MemoryBlock = typeof MemoryBlock.Type;

export const ThreadMemorySnapshot = Schema.Struct({
  revision: NonNegativeInt,
  blocks: Schema.Array(MemoryBlock),
  canUndo: Schema.Boolean,
});
export type ThreadMemorySnapshot = typeof ThreadMemorySnapshot.Type;

const requestId = TrimmedNonEmptyString.check(Schema.isMaxLength(256));
const edit = { requestId, expectedRevision: NonNegativeInt };
export const ThreadMemoryChange = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("append"),
    requestId,
    text: Schema.String,
    sourceThreadId: Schema.optionalKey(ThreadId),
    sourceTaskId: Schema.optionalKey(NodeId),
  }),
  Schema.Struct({ kind: Schema.Literal("replace"), ...edit, text: Schema.String }),
  Schema.Struct({ kind: Schema.Literals(["clear", "undo"]), ...edit }),
]);
export type ThreadMemoryChange = typeof ThreadMemoryChange.Type;

export const ThreadMemoryInput = Schema.Struct({ threadId: ThreadId });
export const ThreadMemoryUpdateInput = Schema.Struct({
  threadId: ThreadId,
  change: ThreadMemoryChange,
});
export const ThreadMemoryUpdateResult = Schema.Struct({
  status: Schema.Literals(["ok", "revision_conflict"]),
  snapshot: ThreadMemorySnapshot,
});
export type ThreadMemoryUpdateResult = typeof ThreadMemoryUpdateResult.Type;

export const ThreadMemoryEvent = Schema.Union([
  Schema.Struct({ type: Schema.Literal("snapshot"), snapshot: ThreadMemorySnapshot }),
  Schema.Struct({ type: Schema.Literal("revision"), revision: NonNegativeInt }),
]);
export type ThreadMemoryEvent = typeof ThreadMemoryEvent.Type;

export class ThreadMemoryError extends Schema.TaggedError<ThreadMemoryError>()(
  "ThreadMemoryError",
  {
    code: Schema.Literals([
      "unavailable",
      "remote_family",
      "too_large",
      "request_mismatch",
      "nothing_to_undo",
      "invalid_cursor",
      "empty_text",
    ]),
  },
) {
  override get message(): string {
    switch (this.code) {
      case "remote_family":
        return "Shared notes are only available on the delegating machine.";
      case "too_large":
        return "Shared notes exceed 64 KiB.";
      case "request_mismatch":
        return "This request ID was used for another change.";
      case "nothing_to_undo":
        return "There is no previous version of these notes.";
      case "invalid_cursor":
        return "Restart reading shared notes from the first page.";
      case "empty_text":
        return "Shared notes need nonblank text.";
      case "unavailable":
        return "Shared notes are unavailable.";
    }
  }
}
