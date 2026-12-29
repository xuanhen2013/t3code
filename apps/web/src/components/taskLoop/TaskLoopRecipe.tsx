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
import type { TaskLoopConfigPatch, TaskLoopRun } from "@t3tools/contracts/taskLoop";
import { useGT, useMessages } from "gt-react";
import {
  ArrowRightIcon,
  ChevronDownIcon,
  GitBranchIcon,
  LockKeyholeIcon,
  SlidersHorizontalIcon,
} from "lucide-react";
import { type ReactNode, useState } from "react";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useManagedPolicy } from "~/state/managedPolicy";
import { serverEnvironment, EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { ComposerControl } from "../chat/ComposerControl";
import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { modeLabel, targetLabel } from "./taskLoopCopy";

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
    (["developerPresetId", "reviewerPresetId", "reviewMode"] as const).filter((field) =>
      isManagedSettingPath(policy, `taskLoopDefaults.${field}`),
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
  const reviewer = presets.find((p) => p.id === config.reviewerPresetId);
  const same =
    developer && reviewer && presetsShareModelOrProvider(developer, reviewer, providers, instances);
  return (
    <div className="grid min-w-0 gap-2.5 text-xs">
      {(
        [
          ["developerPresetId", gt`Developer`, gt`Auto (current chat model)`],
          ["reviewerPresetId", gt`Reviewer`, gt`Auto (prefer a different model family)`],
        ] as const
      ).map(([key, label, automatic]) => (
        <div key={key} className="grid min-w-0 gap-1">
          <span className="flex items-center gap-1">
            {label}
            {locked.has(key) && <LockKeyholeIcon className="size-3" />}
          </span>
          <Select
            value={config[key] ?? ""}
            disabled={locked.has(key)}
            onValueChange={(id) => {
              if (id !== null) change({ [key]: id || null });
            }}
          >
            <SelectTrigger size="sm" aria-label={label}>
              <SelectValue>{presetName(recipe, key, automatic)}</SelectValue>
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
      ))}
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

function DeliverySelect({
  recipe,
  compact,
  disabled,
}: {
  recipe: Recipe;
  compact?: boolean;
  disabled?: boolean;
}) {
  const { config, change, targets } = recipe;
  const gt = useGT();
  const m = useMessages();
  const label = m(targetLabel[config.deliveryTarget]);
  return (
    <Select
      disabled={disabled}
      value={config.deliveryTarget}
      onValueChange={(deliveryTarget) => {
        if (deliveryTarget) change({ deliveryTarget });
      }}
    >
      <SelectTrigger
        size={compact ? "compact" : "sm"}
        className={compact ? "w-auto max-w-28 min-w-0" : undefined}
        aria-label={gt`Delivery target`}
      >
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
      size="compact"
      aria-label={label}
      title={label}
      onClick={() => void navigate({ to: "/settings/presets", search: { machine: environmentId } })}
    >
      <SlidersHorizontalIcon />
      <span className={compact ? "hidden @[420px]/runway:inline" : undefined}>{label}</span>
    </Button>
  );
}

export function RecipePopover({
  recipe,
  children,
  disabled,
  direct,
  onResume,
}: {
  recipe: Recipe;
  children?: ReactNode;
  disabled?: boolean;
  direct?: { hasText: boolean; launch: () => void };
  onResume?: () => void;
}) {
  const gt = useGT();
  const adjust = onResume ? gt`Adjust partners` : gt`Adjust task settings`;
  return (
    <Popover>
      <PopoverTrigger
        disabled={disabled}
        aria-label={adjust}
        title={adjust}
        render={
          direct ? (
            <ComposerControl
              size="xs"
              className="w-7 rounded-s-none border-s-border/75 px-0 pointer-coarse:after:min-w-0 sm:w-6"
            />
          ) : (
            <Button
              type="button"
              size="compact"
              variant={onResume ? "secondary" : "outline"}
              className="min-w-0 shrink"
            />
          )
        }
      >
        {children && (
          <SlidersHorizontalIcon className="size-3.5 @[520px]/desk:hidden @[600px]/desk:block" />
        )}
        {children}
        {onResume ? (
          <>
            <SlidersHorizontalIcon />
            <span className="hidden @[420px]/runway:inline">{adjust}</span>
          </>
        ) : (
          <ChevronDownIcon className="size-3.5" />
        )}
      </PopoverTrigger>
      <PopoverPopup
        {...composerFloatingLayerProps}
        side={onResume ? "bottom" : "top"}
        align={direct ? "start" : "end"}
        width="md"
        padding="compact"
      >
        {direct && (
          <div className="mb-2.5 grid gap-1 border-b border-border/70 pb-2.5">
            <PopoverClose
              disabled={!direct.hasText}
              render={
                <Button
                  type="button"
                  size="sm-multiline"
                  variant="secondary"
                  data-testid="task-loop-launch"
                  onClick={direct.launch}
                />
              }
            >
              <ArrowRightIcon />
              {gt`Run directly in clean context`}
            </PopoverClose>
            {!direct.hasText && (
              <p className="text-center text-xs text-muted-foreground">
                {gt`Enter a requirement in the composer to run it directly.`}
              </p>
            )}
          </div>
        )}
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

export function RecipeStrip({
  recipe,
  run,
  disabled,
}: {
  recipe: Recipe;
  run: TaskLoopRun;
  disabled: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { config, change } = recipe;
  const developer = presetName(
    recipe,
    "developerPresetId",
    (!run.config.developerPresetId && run.developerSelection?.model) || gt`Developer`,
  );
  const reviewer = presetName(
    recipe,
    "reviewerPresetId",
    (!run.config.reviewerPresetId && run.reviewerSelection?.model) || gt`Reviewer`,
  );
  return (
    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5 text-xs">
      <RecipePopover recipe={recipe} disabled={disabled}>
        <span className="min-w-0 truncate">{developer}</span>
        <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground" />
        <span className="min-w-0 truncate">{reviewer}</span>
      </RecipePopover>
      <div className="hidden max-w-full flex-wrap items-center gap-1 @[520px]/desk:flex @[600px]/desk:gap-1.5">
        <Button
          type="button"
          size="compact"
          variant="secondary"
          disabled={disabled || recipe.locked.has("reviewMode")}
          title={
            recipe.locked.has("reviewMode") ? gt`Locked by your organization` : gt`Review mode`
          }
          onClick={() => change({ reviewMode: config.reviewMode === "auto" ? "manual" : "auto" })}
        >
          <span className="max-w-24 truncate @[680px]/desk:max-w-36">
            {m(modeLabel[config.reviewMode])}
          </span>
        </Button>
        <label
          className="flex h-7 items-center gap-1.5 rounded-md border border-input px-2 has-data-checked:border-task-loop/40 has-data-checked:bg-task-loop/10 has-data-checked:text-task-loop-foreground"
          aria-label={
            recipe.isGit ? gt`Separate branch` : gt`Separate branches require a Git repository.`
          }
        >
          <GitBranchIcon className="hidden size-3.5 @[680px]/desk:block" />
          <span className="max-w-20 truncate @[680px]/desk:max-w-32">{gt`Separate branch`}</span>
          <Switch
            size="sm"
            aria-label={gt`Separate branch`}
            checked={config.useWorktree}
            disabled={disabled || !recipe.isGit}
            onCheckedChange={(useWorktree) => change({ useWorktree })}
          />
        </label>
        <div className="flex border-input @[600px]/desk:border-s @[600px]/desk:ps-1.5">
          <DeliverySelect recipe={recipe} compact disabled={disabled} />
        </div>
      </div>
    </div>
  );
}
