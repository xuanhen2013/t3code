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
  ArrowRightIcon,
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
import { ComposerControl } from "../chat/ComposerControl";
import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { Button } from "../ui/button";
import { Popover, PopoverClose, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Switch } from "../ui/switch";
import { ReviewerPicker } from "./ReviewerPicker";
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
        locked={locked.has("reviewerPresetIds")}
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

export function RecipePopover({
  recipe,
  disabled,
  direct,
  onResume,
}: {
  recipe: Recipe;
  disabled?: boolean;
  direct?: { hasText: boolean; launch: () => void };
  onResume?: () => void;
}) {
  const gt = useGT();
  const adjust = direct
    ? gt`Adjust task settings`
    : onResume
      ? gt`Adjust presets`
      : gt`Advanced settings`;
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
            <Button type="button" size={onResume ? "compact" : "icon-sm"} variant="ghost-muted" />
          )
        }
      >
        {direct ? <ChevronDownIcon className="size-3.5" /> : onResume ? adjust : <SettingsIcon />}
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
