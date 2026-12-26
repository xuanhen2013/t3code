import type { ModelPreset } from "@t3tools/contracts/settings";

export function modelPresetSummary(preset: ModelPreset): string {
  return [
    preset.model,
    ...preset.options.map(({ id, value }) =>
      typeof value === "boolean" ? `${id}=${value}` : value,
    ),
  ].join(" · ");
}
