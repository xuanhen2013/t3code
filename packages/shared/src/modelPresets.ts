import { normalizePresetAlias, type ModelPreset } from "@t3tools/contracts";
import type { Nodes } from "mdast";
import remarkParse from "remark-parse";
import { unified } from "unified";

export { normalizePresetAlias };

const parser = unified().use(remarkParse);
const fold = (text: string) => text.normalize("NFKC").toUpperCase().toLowerCase();

export function matchModelPresetMentions(
  text: string,
  presets: readonly ModelPreset[],
): readonly ModelPreset[] {
  if (presets.length === 0 || !/@|preset:/i.test(text)) return [];
  const aliases = presets
    .map((preset) => ({ preset, alias: normalizePresetAlias(preset.alias) }))
    .sort((a, b) => b.alias.length - a.alias.length);
  const matches = new Set<ModelPreset>();
  const visit = (node: Nodes) => {
    if (node.type === "text") {
      const body = fold(node.value).replace(/"[^"\n]*"|“[^”\n]*”|「[^」\n]*」|'[^'\n]*'/gu, " ");
      for (const match of body.matchAll(/(?:^|[\s([{,;:!?、。])(?:@|preset:)/gu)) {
        const rest = body.slice(match.index + match[0].length);
        const found = aliases.find(
          ({ alias }) =>
            rest.startsWith(alias) &&
            /^(?:$|[\s)\]},;:!?、。]|\.(?![\p{L}\p{N}_./\\]))/u.test(rest.slice(alias.length)),
        );
        if (found) matches.add(found.preset);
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
