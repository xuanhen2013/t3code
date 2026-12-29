// oxlint-disable-next-line effecttsgo/node-builtin-import -- Stable server-created identifiers and synchronous SHA-256 card digests.
import * as NodeCrypto from "node:crypto";
import {
  TaskCardContent,
  type TaskCard,
  type TaskLoopBadge,
  type TaskLoopRun,
  type TaskLoopPhase,
} from "@t3tools/contracts/taskLoop";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

const encodeContent = Schema.encodeSync(Schema.fromJsonString(TaskCardContent));
export const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export function sealCard(content: TaskCardContent, previous?: TaskCard | null): TaskCard {
  const cardDigest = digest(encodeContent(content));
  if (previous?.cardDigest === cardDigest) return previous;
  return { ...content, cardRevision: (previous?.cardRevision ?? 0) + 1, cardDigest };
}

const badgeColor: Record<TaskLoopPhase, TaskLoopBadge["color"]> = {
  challenging: "blue",
  awaiting_card: "amber",
  developing: "blue",
  checking: "violet",
  reviewing: "blue",
  awaiting_decision: "amber",
  delivering: "blue",
  completed: "green",
  paused: "amber",
  failed: "amber",
  cancelled: "none",
};

export const transition = Effect.fn("TaskLoop.transition")(function* (
  run: TaskLoopRun,
  phase: TaskLoopPhase,
  code: TaskLoopRun["statusReason"]["code"],
): Effect.fn.Return<TaskLoopRun> {
  const color = badgeColor[phase];
  return {
    ...run,
    phase,
    statusReason: { code },
    revision: run.revision + 1,
    badge: { ...run.badge, color, needsAttention: color === "amber" },
    updatedAt: DateTime.formatIso(yield* DateTime.now),
  };
});
