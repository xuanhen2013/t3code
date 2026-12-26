import { collectComposerModelMentions } from "@t3tools/client-runtime/composer-model-mentions";
import {
  providerSkillHasFile,
  type ProviderMentionSkill,
} from "@t3tools/client-runtime/providerSkills";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { formatProviderSkillDisplayName } from "@t3tools/shared/inlineSkills";
import { matchInlinePresetTokens } from "@t3tools/shared/modelPresets";
import { T, useGT } from "gt-react";
import { Children, cloneElement, isValidElement, type ReactNode } from "react";
import { matchInlineSkills } from "@t3tools/shared/inlineSkills";

import { useRightPanelStore } from "~/rightPanelStore";
import { SKILL_CHIP_ICON_SVG } from "../composerInlineChip";
import { ContextChipPopover, ContextChipShell } from "../contextChipParts";
import { Button } from "../ui/button";
import { PopoverClose } from "../ui/popover";
import { ModelMentionChip } from "./ModelMentionChip";

type InlineChip = { start: number; end: number; node: ReactNode };

function SkillInlineText(props: {
  text: string;
  skills: ReadonlyArray<ProviderMentionSkill>;
  threadRef: ScopedThreadRef | undefined;
  environmentId: EnvironmentId | null;
}) {
  const chips: InlineChip[] = [];
  for (const { start, end, skill, rawText } of matchInlineSkills(props.text, props.skills)) {
    chips.push({
      start,
      end,
      node: (
        <SkillChipPopover
          key={`${start}:${skill.name}`}
          label={formatProviderSkillDisplayName(skill)}
          description={skillPopoverDescription(skill)}
          copyMarkdown={rawText}
          onViewInstructions={skillInstructionsOpener(props.threadRef, skill)}
        />
      ),
    });
  }
  for (const mention of collectComposerModelMentions(props.text)) {
    chips.push({
      start: mention.start,
      end: mention.end,
      node: (
        <ModelMentionChip
          key={`${mention.start}:model`}
          environmentId={props.environmentId}
          instanceId={mention.instanceId}
          model={mention.model}
          source={mention.source}
        />
      ),
    });
  }
  return renderInlineChips(props.text, chips);
}

export function renderInlineChips(
  text: string,
  chips: InlineChip[],
  excluded?: (start: number) => boolean,
): ReactNode {
  for (const { alias, start, end } of matchInlinePresetTokens(text)) {
    if (excluded?.(start)) continue;
    chips.push({
      start,
      end,
      node: (
        <ContextChipShell
          key={`${start}:preset`}
          kind="model"
          icon={<span aria-hidden className="size-1.5 rounded-full bg-current" />}
          label={`@${alias}`}
        />
      ),
    });
  }
  if (chips.length === 0) return text;

  const nodes: ReactNode[] = [];
  let cursor = 0;
  for (const chip of chips.toSorted((left, right) => left.start - right.start)) {
    if (chip.start < cursor) continue;
    if (chip.start > cursor) {
      nodes.push(text.slice(cursor, chip.start));
    }
    nodes.push(chip.node);
    cursor = chip.end;
  }
  if (cursor < text.length) {
    nodes.push(text.slice(cursor));
  }
  return nodes;
}

export function renderSkillInlineMarkdownChildren(
  children: ReactNode,
  skills: ReadonlyArray<ProviderMentionSkill>,
  threadRef: ScopedThreadRef | undefined,
  environmentId: EnvironmentId | null,
): ReactNode {
  return Children.map(children, (child) => {
    if (typeof child === "string") {
      return (
        <SkillInlineText
          text={child}
          skills={skills}
          threadRef={threadRef}
          environmentId={environmentId}
        />
      );
    }
    if (!isValidElement<{ children?: ReactNode; node?: { tagName?: string } }>(child)) {
      return child;
    }
    // Custom markdown components replace intrinsic types; check their hast tags.
    const markdownTagName = typeof child.type === "string" ? child.type : child.props.node?.tagName;
    if (markdownTagName === "code" || markdownTagName === "a") {
      return child;
    }
    if (!("children" in child.props)) {
      return child;
    }
    return cloneElement(
      child,
      undefined,
      renderSkillInlineMarkdownChildren(child.props.children, skills, threadRef, environmentId),
    );
  });
}

export function skillPopoverDescription(
  skill: Pick<ProviderMentionSkill, "description" | "shortDescription">,
) {
  return skill.description?.trim() || skill.shortDescription?.trim() || null;
}

export function skillInstructionsOpener(
  threadRef: ScopedThreadRef | null | undefined,
  skill: Pick<ProviderMentionSkill, "path"> | undefined,
) {
  const path = skill?.path;
  if (!threadRef || !path || !providerSkillHasFile({ path })) return undefined;
  return () => useRightPanelStore.getState().openFile(threadRef, path);
}

export function SkillChipPopover(props: {
  label: string;
  description: string | null | undefined;
  copyMarkdown?: string | undefined;
  onViewInstructions: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <ContextChipPopover
      kind="skill"
      icon={<SkillChipIcon />}
      label={props.label}
      accessibleLabel={gt`Skill ${{ label: props.label }}`}
      copyMarkdown={props.copyMarkdown}
    >
      <div className="space-y-3 p-2 text-sm">
        <p className="font-medium">{props.label}</p>
        <p>{props.description || gt`No description is available for this skill.`}</p>
        {props.onViewInstructions ? (
          <PopoverClose
            render={<Button variant="outline" size="sm" />}
            onClick={props.onViewInstructions}
          >
            <T>View instructions</T>
          </PopoverClose>
        ) : null}
      </div>
    </ContextChipPopover>
  );
}

export function SkillChipIcon() {
  return (
    <span
      aria-hidden="true"
      className="contents"
      dangerouslySetInnerHTML={{ __html: SKILL_CHIP_ICON_SVG }}
    />
  );
}
