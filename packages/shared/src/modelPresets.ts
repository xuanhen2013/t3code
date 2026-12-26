import {
  isValidPresetAlias,
  normalizePresetAlias,
  type ModelPreset,
} from "@t3tools/contracts/settings";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

export { normalizePresetAlias };

const parser = unified().use(remarkParse);

// Capture before normalizing so source offsets stay exact even when NFKC expands a character.
// A period can end a sentence, but a file extension or path must never match an alias prefix.
const TOKEN_END = String.raw`\s)\]},;:!?、。，；：！？）］｝`;
const PRESET_TOKEN = new RegExp(
  String.raw`(?:^|[\s([{,;:!?、。，；：！？（［｛])[*~]*(@|preset:)([^${TOKEN_END}*~.．]+)` +
    String.raw`(?=[*~]*(?:$|[${TOKEN_END}]|[.．](?![\p{L}\p{M}\p{N}_./\\])))`,
  "giu",
);

export function* matchInlinePresetTokens(text: string, includeBare = false) {
  if (!includeBare && !/preset:/i.test(text)) return;
  for (const match of text.matchAll(PRESET_TOKEN)) {
    const prefix = match[1]!;
    const alias = match[2]!;
    if ((!includeBare && prefix === "@") || !isValidPresetAlias(alias)) continue;
    const end = match.index + match[0].length;
    yield { alias, start: end - alias.length - prefix.length, end };
  }
}

export function matchModelPresetMentions(
  text: string,
  presets: readonly ModelPreset[],
  onMention?: (preset: ModelPreset, start: number, end: number) => void,
): readonly ModelPreset[] {
  if (presets.length === 0 || !/@|preset:/i.test(text)) return [];
  const aliases = new Map(
    presets
      .filter((preset) => isValidPresetAlias(preset.alias))
      .map((preset) => [normalizePresetAlias(preset.alias), preset]),
  );
  if (!aliases.size) return [];
  const matches = new Set<ModelPreset>();
  const visit = (node: Nodes) => {
    if (node.type === "text") {
      const offset = node.position?.start.offset;
      // Markdown may decode entities or escapes. Never rewrite a different source range.
      const canRewrite =
        onMention &&
        offset !== undefined &&
        text.slice(offset, node.position?.end.offset) === node.value;
      const body = node.value.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|'[^'\n]*'/gu, (quoted) =>
        " ".repeat(quoted.length),
      );
      for (const { alias, start, end } of matchInlinePresetTokens(body, true)) {
        const preset = aliases.get(normalizePresetAlias(alias));
        if (!preset) continue;
        matches.add(preset);
        if (canRewrite) onMention(preset, offset + start, offset + end);
      }
    } else if (
      node.type === "root" ||
      node.type === "paragraph" ||
      node.type === "heading" ||
      node.type === "list" ||
      node.type === "listItem" ||
      node.type === "strong" ||
      node.type === "emphasis"
    ) {
      for (const child of node.children) visit(child);
    }
  };
  visit(parser.parse(text));
  return [...matches];
}
