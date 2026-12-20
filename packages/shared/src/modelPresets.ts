import { normalizePresetAlias, type ModelPreset } from "@t3tools/contracts";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

export { normalizePresetAlias };

const parser = unified().use(remarkParse);
const fold = (text: string) => text.normalize("NFKC").toUpperCase().toLowerCase();

// Build an offset map only for editor text whose Unicode folding can change character widths.
// Repeatedly folding the whole prefix is quadratic on long pasted prompts.
function sourceOffsets(raw: string) {
  const offsets = new Map<number, number>();
  let position = 0;
  // Mentions start and end on word boundaries. Fold words together so combining
  // marks, compatible characters and decomposed syllables retain their widths.
  for (const { index, 0: segment } of raw.matchAll(/[\p{L}\p{M}\p{N}]+|./gsu)) {
    offsets.set(position, index);
    position += fold(segment).length;
  }
  offsets.set(position, raw.length);
  return offsets;
}

export function matchModelPresetMentions(
  text: string,
  presets: readonly ModelPreset[],
  onMention?: (preset: ModelPreset, start: number, end: number) => void,
): readonly ModelPreset[] {
  if (presets.length === 0 || !/@|preset:/i.test(text)) return [];
  const aliases = presets
    .map((preset) => ({ preset, alias: normalizePresetAlias(preset.alias) }))
    .sort((a, b) => b.alias.length - a.alias.length);
  const matches = new Set<ModelPreset>();
  const visit = (node: Nodes) => {
    if (node.type === "text") {
      const normalized = fold(node.value);
      const offset = node.position?.start.offset;
      const raw =
        onMention && offset !== undefined ? text.slice(offset, node.position?.end.offset) : null;
      let offsets: Map<number, number> | undefined;
      const body = normalized.replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|'[^'\n]*'/gu, (quoted) =>
        " ".repeat(quoted.length),
      );
      for (const match of body.matchAll(/(?:^|[\s([{,;:!?、。])(?:@|preset:)/gu)) {
        const rest = body.slice(match.index + match[0].length);
        const found = aliases.find(
          ({ alias }) =>
            rest.startsWith(alias) &&
            /^(?:$|[\s)\]},;:!?、。]|\.(?![\p{L}\p{N}_./\\]))/u.test(rest.slice(alias.length)),
        );
        if (!found) continue;
        matches.add(found.preset);
        // Markdown may decode entities or escapes. Never rewrite a different source range.
        if (!onMention || offset === undefined || raw !== node.value) continue;
        const afterPrefix = match.index + match[0].length;
        const start = afterPrefix - (match[0].endsWith("@") ? 1 : "preset:".length);
        const end = afterPrefix + found.alias.length;
        if (
          raw.length === normalized.length &&
          fold(raw.slice(start, end)) === normalized.slice(start, end)
        ) {
          onMention(found.preset, offset + start, offset + end);
        } else {
          offsets ??= sourceOffsets(raw);
          const from = offsets.get(start);
          const to = offsets.get(end);
          if (from !== undefined && to !== undefined)
            onMention(found.preset, offset + from, offset + to);
        }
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
