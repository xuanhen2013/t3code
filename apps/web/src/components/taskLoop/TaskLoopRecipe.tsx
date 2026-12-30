import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { presetsShareModelOrProvider } from "@t3tools/client-runtime/provider-models";
import {
  taskLoopRecipe,
  taskLoopTargets,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { reviewerPresets, type TaskLoopConfigPatch } from "@t3tools/contracts/taskLoop";
import { useGT, useMessages } from "gt-react";
import {
  ListChecksIcon,
  ListTreeIcon,
  PlayIcon,
  ScanSearchIcon,
  ChevronDownIcon,
  SettingsIcon,
  LockKeyholeIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { useState } from "react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useManagedPolicy } from "~/state/managedPolicy";
import { serverEnvironment, EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { ComposerControl, ComposerControlIcon } from "../chat/ComposerControl";
import { composerFloatingLayerProps, useComposerMenuProps } from "../chat/composerEventScope";
import { Button } from "../ui/button";
import {
  Menu,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuSub,
  MenuSubPopup,
  MenuSubTrigger,
  MenuTrigger,
} from "../ui/menu";
import type { TaskLoopAction } from "./taskLoop.logic";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { ReviewerPicker } from "./ReviewerPicker";
import { modeLabel, targetLabel, taskLoopReason } from "./taskLoopCopy";

export function useTaskLoopRecipe(input: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  repository: RepositoryIdentity | null | undefined;
  isGit: boolean;
  useWorktree: boolean;
}) {
  const { environmentId, projectId, repository, isGit } = input;
  const settings = useEnvironmentSettings(environmentId);
  const policy = useManagedPolicy(environmentId);
  const targets = taskLoopTargets(repository, isGit);
  const locked = new Set(
    (["developerPresetId", "reviewerPresetId", "reviewerPresetIds", "reviewMode"] as const).filter(
      (field) => isManagedSettingPath(policy, `taskLoopDefaults.${field}`),
    ),
  );
  const remembered = useAtomValue(
    serverEnvironment.taskLoopProjectRecipesAtom(environmentId),
    (recipes) => recipes.find((recipe) => recipe.projectId === projectId),
  );
  const [edit, setEdit] = useState<{
    projectId: ProjectId | null;
    environmentId: EnvironmentId;
    recipeVersion: string | undefined;
    overrides: TaskLoopConfigPatch;
  } | null>(null);
  const overrides =
    edit?.projectId === projectId &&
    edit.environmentId === environmentId &&
    edit.recipeVersion === remembered?.updatedAt
      ? edit.overrides
      : {};
  const config = taskLoopRecipe({
    settings,
    remembered: remembered?.config,
    overrides,
    locked,
    targets,
    isGit,
    useWorktree: input.useWorktree,
  });
  return {
    environmentId,
    config,
    locked,
    targets,
    isGit,
    presets: settings.modelPresets,
    change: (patch: TaskLoopConfigPatch) =>
      setEdit({
        projectId,
        environmentId,
        recipeVersion: remembered?.updatedAt,
        overrides: { ...overrides, ...patch },
      }),
  };
}

export type Recipe = ReturnType<typeof useTaskLoopRecipe>;

export function presetName(
  recipe: Recipe,
  field: "developerPresetId" | "reviewerPresetId",
  fallback: string,
) {
  const preset = recipe.presets.find((p) => p.id === recipe.config[field]);
  return preset ? `@${preset.alias}` : fallback;
}

function RecipeFields({ recipe }: { recipe: Recipe }) {
  const { config, change, locked, presets, isGit, environmentId } = recipe;
  const gt = useGT();
  const m = useMessages();
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const instances = useEnvironmentSettings(environmentId, (settings) => settings.providerInstances);
  const developer = presets.find((p) => p.id === config.developerPresetId);
  const { reviewerPresetIds } = reviewerPresets(config);
  const same =
    developer &&
    presets.some(
      (p) =>
        reviewerPresetIds.includes(p.id) &&
        presetsShareModelOrProvider(developer, p, providers, instances),
    );
  const label = gt`Developer`;
  const automatic = gt`Auto (current chat model)`;
  return (
    <div className="grid min-w-0 gap-2.5 text-xs">
      <div className="grid min-w-0 gap-1">
        <span className="flex items-center gap-1">
          {label}
          {locked.has("developerPresetId") && <LockKeyholeIcon className="size-3" />}
        </span>
        <Select
          value={config.developerPresetId ?? ""}
          disabled={locked.has("developerPresetId")}
          onValueChange={(id) => {
            if (id !== null) change({ developerPresetId: id || null });
          }}
        >
          <SelectTrigger size="sm" aria-label={label}>
            <SelectValue>{presetName(recipe, "developerPresetId", automatic)}</SelectValue>
          </SelectTrigger>
          <SelectPopup {...composerFloatingLayerProps}>
            <SelectItem value="">{automatic}</SelectItem>
            {presets.map((p) => (
              <SelectItem key={p.id} value={p.id} label={p.alias}>
                <bdi>@{p.alias}</bdi> <span className="text-muted-foreground">{p.model}</span>
              </SelectItem>
            ))}
          </SelectPopup>
        </Select>
      </div>
      <ReviewerPicker
        composer
        presets={presets}
        config={config}
        locked={locked.has("reviewerPresetId") || locked.has("reviewerPresetIds")}
        onChange={change}
      />
      {same && (
        <p
          role="status"
          className="text-muted-foreground"
        >{gt`For a second opinion, try a reviewer from a different model family.`}</p>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span className="flex items-center gap-1">
          {gt`Review mode`}
          {locked.has("reviewMode") && <LockKeyholeIcon className="size-3" />}
        </span>
        <Select
          value={config.reviewMode}
          disabled={locked.has("reviewMode")}
          onValueChange={(reviewMode) => {
            if (reviewMode) change({ reviewMode });
          }}
        >
          <SelectTrigger size="sm" aria-label={gt`Review mode`}>
            <SelectValue>{m(modeLabel[config.reviewMode])}</SelectValue>
          </SelectTrigger>
          <SelectPopup {...composerFloatingLayerProps}>
            <SelectItem value="auto">{gt`Fix automatically (up to 2 rounds)`}</SelectItem>
            <SelectItem value="manual">{m(modeLabel.manual)}</SelectItem>
          </SelectPopup>
        </Select>
      </div>
      {locked.size > 0 && (
        <span className="text-muted-foreground">{gt`Locked by your organization`}</span>
      )}
      <label className="flex items-center justify-between gap-1">
        <span>{gt`Separate branch`}</span>
        <Switch
          size="sm"
          disabled={!isGit}
          checked={config.useWorktree}
          onCheckedChange={(useWorktree) => change({ useWorktree })}
        />
      </label>
      {!isGit && (
        <span className="text-muted-foreground">{gt`Separate branches require a Git repository.`}</span>
      )}
      <div className="flex flex-wrap items-center justify-between gap-1">
        <span>{gt`Delivery target`}</span>
        <DeliverySelect recipe={recipe} />
      </div>
    </div>
  );
}

function DeliverySelect({ recipe }: { recipe: Recipe }) {
  const { config, change, targets } = recipe;
  const gt = useGT();
  const m = useMessages();
  const label = m(targetLabel[config.deliveryTarget]);
  return (
    <Select
      value={config.deliveryTarget}
      onValueChange={(deliveryTarget) => {
        if (deliveryTarget) change({ deliveryTarget });
      }}
    >
      <SelectTrigger size="sm" aria-label={gt`Delivery target`}>
        <SelectValue>{label}</SelectValue>
      </SelectTrigger>
      <SelectPopup {...composerFloatingLayerProps}>
        {targets.map((target) => (
          <SelectItem key={target} value={target}>
            {m(targetLabel[target])}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

export function ManagePresets({
  environmentId,
  compact = false,
}: {
  environmentId: EnvironmentId;
  compact?: boolean;
}) {
  const navigate = useNavigate();
  const gt = useGT();
  const label = gt`Manage presets…`;
  return (
    <Button
      type="button"
      variant="ghost-muted"
      size={compact ? "icon-xs" : "compact"}
      aria-label={label}
      title={label}
      onClick={() => void navigate({ to: "/settings/presets", search: { machine: environmentId } })}
    >
      <SlidersHorizontalIcon />
      {!compact && label}
    </Button>
  );
}

export function TaskLoopMenu({
  recipe,
  disabled,
  canPlan,
  hasText,
  reviewOrigin,
  onStart,
}: {
  recipe: Recipe;
  disabled: boolean;
  canPlan: boolean;
  hasText: boolean;
  reviewOrigin: "working_tree" | "branch" | null;
  onStart: (action: TaskLoopAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const menuProps = useComposerMenuProps();
  const label = gt`Task loop`;
  const items = [
    {
      action: "challenge",
      icon: ListChecksIcon,
      label: gt`Plan task`,
      hint: canPlan
        ? gt`Cross-check the plan and wait for your approval.`
        : m(taskLoopReason.message_unavailable),
      enabled: canPlan,
    },
    {
      action: "launch",
      icon: PlayIcon,
      label: gt({ context: "start a task without planning" })`Start work`,
      hint: !hasText
        ? gt`Enter a requirement to start work.`
        : recipe.config.useWorktree
          ? gt`Skip planning and run the task on a separate branch.`
          : gt`Skip planning and run the task in this workspace.`,
      enabled: hasText,
    },
    {
      action: "review_changes",
      icon: ScanSearchIcon,
      label: gt`Review current changes`,
      hint: !recipe.isGit
        ? gt`Review requires a Git repository.`
        : !reviewOrigin
          ? m(taskLoopReason.no_changes)
          : reviewOrigin === "branch"
            ? gt`Skip development and cross-check the commits on this branch.`
            : gt`Skip development and run checks and cross-review on current changes.`,
      enabled: !!reviewOrigin,
    },
  ] as const;
  return (
    <Menu>
      <MenuTrigger
        disabled={disabled}
        render={
          <ComposerControl
            size="xs"
            data-composer-context-control
            data-testid="task-loop-control"
            aria-label={label}
          />
        }
      >
        <ComposerControlIcon
          icon={ListTreeIcon}
          size="xs"
          className="hidden @[420px]/actions:block"
        />
        <span data-composer-control-label className="max-w-24 truncate">
          {label}
        </span>
        <ChevronDownIcon aria-hidden="true" data-composer-control-chevron className="size-3" />
      </MenuTrigger>
      <MenuPopup align="start" side="top" {...menuProps}>
        <div className="w-76 max-w-full">
          {items.map(({ action, icon: Icon, label: title, hint, enabled }) => (
            <MenuItem
              key={action}
              aria-label={title}
              aria-description={hint}
              aria-keyshortcuts={action === "challenge" ? "Alt+Shift+K" : undefined}
              disabled={!enabled}
              onClick={() => onStart(action)}
            >
              <Icon aria-hidden="true" />
              <span className="grid min-w-0 gap-0.5 py-1">
                <span className="font-medium">{title}</span>
                <span className="text-xs leading-4 text-muted-foreground">{hint}</span>
              </span>
            </MenuItem>
          ))}
          <MenuSeparator />
          <MenuSub>
            <MenuSubTrigger>
              <SettingsIcon aria-hidden="true" />
              {gt`Default models and rules`}
            </MenuSubTrigger>
            <MenuSubPopup {...composerFloatingLayerProps}>
              <div className="w-76 max-w-full p-2">
                <RecipeFields recipe={recipe} />
              </div>
              <MenuSeparator />
              <ManagePresets environmentId={recipe.environmentId} />
            </MenuSubPopup>
          </MenuSub>
        </div>
      </MenuPopup>
    </Menu>
  );
}

export function RecipePopover({
  recipe,
  disabled,
  onResume,
}: {
  recipe: Recipe;
  disabled?: boolean;
  onResume?: () => void;
}) {
  const gt = useGT();
  const adjust = onResume ? gt`Adjust presets` : gt`Advanced settings`;
  return (
    <Popover>
      <PopoverTrigger
        disabled={disabled}
        aria-label={adjust}
        title={adjust}
        render={
          <Button type="button" size={onResume ? "compact" : "icon-sm"} variant="ghost-muted" />
        }
      >
        {onResume ? adjust : <SettingsIcon />}
      </PopoverTrigger>
      <PopoverPopup
        {...composerFloatingLayerProps}
        side={onResume ? "bottom" : "top"}
        align="end"
        width="md"
        padding="compact"
      >
        <RecipeFields recipe={recipe} />
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-1 border-t border-border/70 pt-1.5">
          <ManagePresets environmentId={recipe.environmentId} />
          {onResume && (
            <PopoverClose render={<Button type="button" size="compact" onClick={onResume} />}>
              {gt`Save and resume`}
            </PopoverClose>
          )}
        </div>
      </PopoverPopup>
    </Popover>
  );
}
