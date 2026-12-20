import { ProviderInstanceId, type ModelPreset } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { matchModelPresetMentions, normalizePresetAlias } from "./modelPresets.ts";

const preset = (id: string, alias: string): ModelPreset => ({
  id,
  alias,
  providerInstanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
  options: [],
});
const astra = preset("one", "Astra");
const coder = preset("two", "Coder");
const presets = [astra, coder];

describe("model preset mentions", () => {
  it("normalizes aliases consistently across casing and Unicode forms", () => {
    expect(normalizePresetAlias("ＡＳＴＲＡ")).toBe(normalizePresetAlias("astra"));
    expect(normalizePresetAlias("CAFÉ")).toBe(normalizePresetAlias("cafe\u0301"));
  });

  it("finds standalone @ mentions and preset tokens without duplicates", () => {
    const found = matchModelPresetMentions(
      "Ask @ASTRA, then preset:coder. @Astra can check the result.",
      presets,
    );
    expect(found).toHaveLength(2);
    expect(found).toEqual(expect.arrayContaining([astra, coder]));
    expect(matchModelPresetMentions("Run preset:ＡＳＴＲＡ", presets)).toEqual([astra]);
  });

  it.each([
    "person@astra.example",
    "src/@Astra/file.ts",
    "@Astral is a different name",
    "`@Astra`",
    "```text\n@Astra\n```",
    "~~~text\npreset:Astra\n~~~",
    "> @Astra said this in a quote",
    'The quoted text "@Astra" is not a request',
  ])("ignores non-mentions in %s", (text) => {
    expect(matchModelPresetMentions(text, presets)).toEqual([]);
  });

  it("still recognizes a mention outside a quote or a code block", () => {
    expect(
      matchModelPresetMentions(
        "> @Astra is quoted\n```\npreset:Astra\n```\nPlease ask @Coder.",
        presets,
      ),
    ).toEqual([coder]);
  });
});
