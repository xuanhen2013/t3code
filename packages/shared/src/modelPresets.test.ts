import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { type ModelPreset } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  matchInlinePresetTokens,
  matchModelPresetMentions,
  normalizePresetAlias,
} from "./modelPresets.ts";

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
  it("finds explicit preset tokens without a preset list and retains original offsets", () => {
    const text =
      "请 preset:安全审查、preset:Cafe\u0301; prefixpreset:Astra preset:Astra/file preset:Astra.ext @Astra preset:gpt-fast.";
    expect(
      [...matchInlinePresetTokens(text)].map(({ alias, start, end }) => ({
        alias,
        source: text.slice(start, end),
      })),
    ).toEqual([
      { alias: "安全审查", source: "preset:安全审查" },
      { alias: "Cafe\u0301", source: "preset:Cafe\u0301" },
      { alias: "gpt-fast", source: "preset:gpt-fast" },
    ]);
    expect([...matchInlinePresetTokens("@Astra", true)].map(({ alias }) => alias)).toEqual([
      "Astra",
    ]);
    expect([...matchInlinePresetTokens("@Astra")]).toEqual([]);
  });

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

  it("matches Unicode and punctuation-safe aliases with exact original source ranges", () => {
    const candidates = [
      preset("cn", "安全审查"),
      preset("cafe", "Café"),
      preset("code", "coder_2"),
      preset("fast", "gpt-fast"),
    ];
    const text = "请 @安全审查、preset:Ｃａｆｅ\u0301; @coder_2, preset:gpt-fast. `preset:coder_2`";
    const ranges: Array<{ alias: string; source: string }> = [];
    expect(
      matchModelPresetMentions(text, candidates, (match, start, end) => {
        ranges.push({ alias: match.alias, source: text.slice(start, end) });
      }),
    ).toEqual(candidates);
    expect(ranges).toEqual([
      { alias: "安全审查", source: "@安全审查" },
      { alias: "Café", source: "preset:Ｃａｆｅ\u0301" },
      { alias: "coder_2", source: "@coder_2" },
      { alias: "gpt-fast", source: "preset:gpt-fast" },
    ]);
  });

  it.each([
    "prefixpreset:Astra",
    "preset:Astra/file",
    "preset:Astra.ext",
    "preset:Astra_more",
    "preset:Astra-longer",
  ])("does not match a partial preset token in %s", (text) => {
    expect(matchModelPresetMentions(text, presets)).toEqual([]);
  });

  it("ignores invalid legacy aliases supplied directly to the matcher", () => {
    const invalid = [preset("dot", "abc.xyz"), preset("slash", "a/b")];
    const ranges: string[] = [];
    const text = "@abc.xyz preset:abc.xyz @a/b preset:a/b";
    expect(
      matchModelPresetMentions(text, invalid, (_match, start, end) => {
        ranges.push(text.slice(start, end));
      }),
    ).toEqual([]);
    expect(ranges).toEqual([]);
  });
});
