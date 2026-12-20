import { useAtomValue } from "@effect/atom-react";
import { collectComposerPresetMentions } from "@t3tools/client-runtime/composer-editor/mentions";
import { serializeEditorDoc } from "@t3tools/client-runtime/composer-editor/rich-text-doc";
import type { EnvironmentId, ModelPreset } from "@t3tools/contracts";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import { resolveWorkspaceFilePath } from "@t3tools/shared/path";
import { Node, type Editor } from "@tiptap/core";
import { NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { Atom } from "effect/reactivity";
import { use, useEffect } from "react";
import { filesystemEnvironment } from "~/state/filesystem";
import { serverEnvironment } from "~/state/server";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";
import { ComposerContextActionsContext } from "../composerContextActions";
import { ContextChipPopover } from "../contextChipParts";
import { modelPresetSummary } from "./modelPresetSummary";

const empty: readonly ModelPreset[] = [];
const presetsAtom = Atom.family((id: EnvironmentId | null) =>
  Atom.make((get) =>
    id ? (get(serverEnvironment.settingsValueAtom(id))?.modelPresets ?? empty) : empty,
  ),
);

function PresetNodeView({ node }: NodeViewProps) {
  const { environmentId } = use(ComposerContextActionsContext);
  const preset = useAtomValue(presetsAtom(environmentId)).find(
    (item) => item.alias === node.attrs.alias,
  );
  return (
    <NodeViewWrapper
      as="span"
      data-composer-preset-chip=""
      className="relative inline-flex max-w-full min-w-0 items-baseline select-none"
    >
      {preset ? (
        <ContextChipPopover
          kind="neutral"
          icon={<span aria-hidden className="size-1.5 rounded-full bg-success" />}
          label={`@${preset.alias}`}
          accessibleLabel={`@${preset.alias}`}
          copyMarkdown={String(node.attrs.source)}
        >
          <div className="space-y-1 p-2 text-xs">
            <p>{modelPresetSummary(preset)}</p>
            {preset.note ? <p className="text-muted-foreground">{preset.note}</p> : null}
          </div>
        </ContextChipPopover>
      ) : (
        String(node.attrs.source)
      )}
    </NodeViewWrapper>
  );
}

export const ComposerPresetExtension = Node.create({
  name: "composer-preset",
  group: "inline",
  inline: true,
  atom: true,
  selectable: true,
  addAttributes() {
    return { alias: { default: "" }, source: { default: "" } };
  },
  renderHTML({ node }) {
    return ["span", { "data-composer-preset": "" }, node.attrs.source];
  },
  addNodeView() {
    return ReactNodeViewRenderer(PresetNodeView);
  },
});

export function useComposerPresetChips(
  editor: Editor | null,
  value: string,
  environmentId: EnvironmentId | null,
  cwd: string | null,
) {
  const presets = useAtomValue(presetsAtom(environmentId));
  const metadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, { reportFailure: false });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reconcile pasted, typed and restored mentions against the live ProseMirror document
  useEffect(() => {
    if (!editor || editor.isDestroyed || !value || !/@|preset:/i.test(value)) return;
    if (presets.length === 0 && !/preset:/i.test(value)) return;
    const { doc, schema } = editor.state;
    let needsParsing = false;
    const tr = editor.state.tr.setMeta("addToHistory", false);
    doc.descendants((node, pos) => {
      if (
        node.type.name === "composer-mention" ||
        (node.isText && /@|preset:/i.test(node.text ?? ""))
      )
        needsParsing = true;
      if (
        node.type.name === "composer-preset" &&
        !presets.some((item) => item.alias === node.attrs.alias)
      )
        tr.replaceWith(
          tr.mapping.map(pos),
          tr.mapping.map(pos + node.nodeSize),
          schema.text(String(node.attrs.source), node.marks),
        );
    });
    if (tr.docChanged) {
      editor.view.dispatch(tr);
      return;
    }
    if (!needsParsing || !presets.length) return;
    const map = serializeEditorDoc(doc);
    if (map.value !== value) return;
    const candidates = collectComposerPresetMentions(value, presets).flatMap(
      ({ start, end, alias, path }) => {
        const run = map.runs.find((run) => run.mdStart <= start && run.mdStart + run.mdLen > start);
        if (!run || run.nodeName === "codeBlock") return [];
        const first = run.mdStart + run.openLen;
        const last = run.mdStart + run.mdLen - run.closeLen;
        if (run.kind === "text" && start >= first && end <= last) {
          return [{ from: run.pmPos + start - first, to: run.pmPos + end - first, alias, path }];
        }
        // A file chip is atomic. Never consume a longer path that shares an alias prefix.
        if (run.nodeName === "composer-mention" && first === start && last === end)
          return [{ from: run.pmPos, to: run.pmPos + 1, alias, path }];
        return [];
      },
    );
    if (!candidates.length) return;
    const paths = [
      ...new Set(
        candidates.flatMap(({ path }) =>
          path && cwd ? [resolveWorkspaceFilePath(path, cwd)] : [],
        ),
      ),
    ];
    const controller = new AbortController();
    const reconcile = async () => {
      const result =
        environmentId && paths.length
          ? await metadata({ environmentId, input: { paths } }, { signal: controller.signal })
          : null;
      if (
        controller.signal.aborted ||
        editor.isDestroyed ||
        editor.state.doc !== doc ||
        editor.view.composing
      )
        return;
      const transaction = editor.state.tr.setMeta("addToHistory", false);
      for (const { from, to, alias, path } of candidates.reverse()) {
        const file =
          path &&
          cwd &&
          result?._tag === "Success" &&
          result.value.entries[paths.indexOf(resolveWorkspaceFilePath(path, cwd))];
        const type = schema.nodes[file ? "composer-mention" : "composer-preset"];
        if (!type) continue;
        transaction.replaceWith(
          from,
          to,
          type.create(
            file && path
              ? { path, source: serializeComposerFileLink(path) }
              : { alias, source: `preset:${alias}` },
            null,
            doc.nodeAt(from)?.marks,
          ),
        );
      }
      if (transaction.docChanged) editor.view.dispatch(transaction);
    };
    void reconcile();
    return () => controller.abort();
  }, [editor, value, environmentId, cwd, presets, metadata]);
}
