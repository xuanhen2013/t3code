import type { OrchestrationV2ConversationMessage } from "@t3tools/contracts/orchestrationV2";
import { matchModelPresetMentions } from "@t3tools/shared/modelPresets";
import * as Effect from "effect/Effect";

import type * as ServerSettings from "../serverSettings.ts";

function presetHint(alias: string): string {
  return `If asked to involve @${alias} (preset:${alias}), call delegate_task(preset=${JSON.stringify(alias)}, task=...) before your own investigation. Skip mere mentions or questions about the preset.`;
}

export function modelPresetPromptHint(
  message: Pick<OrchestrationV2ConversationMessage, "text" | "createdBy" | "scheduledTaskId">,
  getSettings: ServerSettings.ServerSettingsService["Service"]["getSettings"],
) {
  if (
    message.createdBy !== "user" ||
    message.scheduledTaskId != null ||
    !/@|preset:/i.test(message.text)
  ) {
    return Effect.succeed("");
  }
  return getSettings.pipe(
    Effect.map(({ modelPresets }) =>
      matchModelPresetMentions(message.text, modelPresets)
        .map(({ alias }) => presetHint(alias))
        .join("\n"),
    ),
    Effect.orElseSucceed(() => ""),
  );
}
