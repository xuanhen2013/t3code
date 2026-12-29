import { TASK_CARD_DETAILS_MAX_LENGTH, type TaskLoopRun } from "@t3tools/contracts/taskLoop";
import type { TimelineEntry } from "../../session-logic";
import { resolveShortcutCommand } from "../../keybindings";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";

export function taskLoopStartAction(text: string, hasHistory: boolean, challenge: boolean) {
  const draft = text.trim();
  if (!draft && (!challenge || !hasHistory)) return null;
  if (draft.length > TASK_CARD_DETAILS_MAX_LENGTH) return "too-long";
  return challenge ? "challenge" : "launch";
}

export function isChallengeShortcut(event: KeyboardEvent, bindings: ResolvedKeybindingsConfig) {
  return (
    event.code === "KeyK" &&
    event.altKey &&
    event.shiftKey &&
    !event.metaKey &&
    !event.ctrlKey &&
    !event.isComposing &&
    !event.repeat &&
    !event.defaultPrevented &&
    !resolveShortcutCommand(event, bindings, { context: { composerFocus: true } })
  );
}

export function taskLoopHistory(
  entries: readonly TimelineEntry[],
  through: TaskLoopRun["throughMessageId"],
) {
  if (!through) return null;
  const end = entries.findIndex(
    (entry) => entry.kind === "message" && entry.message.id === through,
  );
  if (end < 0) return null;
  let count = 0;
  for (let index = 0; index <= end; index++) {
    if (entries[index]?.kind === "message") count++;
  }
  return { count, remaining: entries.slice(end + 1) };
}
