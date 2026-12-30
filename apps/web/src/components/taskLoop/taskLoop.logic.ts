import { TASK_CARD_DETAILS_MAX_LENGTH } from "@t3tools/contracts/taskLoop";
import { resolveShortcutCommand } from "../../keybindings";
import type { ResolvedKeybindingsConfig } from "@t3tools/contracts/keybindings";

export type TaskLoopAction = "challenge" | "launch" | "review_changes";

export function taskLoopStartAction(text: string, hasHistory: boolean, action: TaskLoopAction) {
  const draft = text.trim();
  if (!draft && (action === "launch" || (action === "challenge" && !hasHistory))) return null;
  if (draft.length > TASK_CARD_DETAILS_MAX_LENGTH) return "too-long";
  return action;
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
