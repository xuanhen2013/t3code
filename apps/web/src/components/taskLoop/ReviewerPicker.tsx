import { presetsShareModelOrProvider } from "@t3tools/client-runtime/provider-models";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { useEnvironmentSettings } from "~/hooks/useSettings";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import type { ModelPreset } from "@t3tools/contracts/settings";
import {
  reviewerPresets,
  taskLoopModelName,
  type TaskLoopConfigPatch,
} from "@t3tools/contracts/taskLoop";
import { useGT } from "gt-react";
import { ArrowUpIcon, LockKeyholeIcon } from "lucide-react";
import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";

export function ReviewerPicker({
  presets,
  config,
  locked,
  onChange,
  composer = false,
}: {
  presets: readonly ModelPreset[];
  config: TaskLoopConfigPatch;
  locked: boolean;
  onChange: (patch: ReturnType<typeof reviewerPresets>) => void;
  composer?: boolean;
}) {
  const gt = useGT();
  const ids = reviewerPresets(config).reviewerPresetIds.filter(
    (id) => locked || presets.some((p) => p.id === id),
  );
  const label = gt`Reviewer`;
  const automatic = gt`Auto (prefer a different model family)`;
  const alias = (id: string) => "@" + (presets.find((p) => p.id === id)?.alias ?? id);
  const names = ids.map(alias).join(", ") || automatic;
  const save = (next: string[]) => onChange(reviewerPresets({ reviewerPresetIds: next }));
  return (
    <div className="grid min-w-0 gap-1">
      <span className="flex items-center gap-1 text-xs font-medium">
        {label}
        {locked && (
          <LockKeyholeIcon className="size-3" aria-label={gt`Locked by your organization`} />
        )}
      </span>
      <Select
        multiple
        value={ids}
        disabled={locked || !presets.length}
        onValueChange={(next) => save(next.includes("") ? [] : next)}
      >
        <SelectTrigger size="sm" aria-label={label} title={names}>
          <SelectValue>
            {ids.length ? (
              <span className="flex min-w-0 gap-x-2.5">
                {ids.map((id) => (
                  <bdi key={id} className="truncate">
                    {alias(id)}
                  </bdi>
                ))}
              </span>
            ) : (
              automatic
            )}
          </SelectValue>
        </SelectTrigger>
        <SelectPopup {...(composer ? composerFloatingLayerProps : {})} alignItemWithTrigger={false}>
          <div className="px-2 py-1 text-xs text-muted-foreground">{gt`Choose up to 3 in priority order`}</div>
          <SelectItem value="">
            <span className="flex items-center gap-2">
              <CheckboxMark checked={!ids.length} />
              {automatic}
            </span>
          </SelectItem>
          {presets.map((preset) => {
            const index = ids.indexOf(preset.id);
            return (
              <SelectItem
                key={preset.id}
                value={preset.id}
                label={preset.alias}
                disabled={index < 0 && ids.length >= 3}
                data-selected={undefined}
              >
                <span className="flex max-w-72 items-center gap-2">
                  <CheckboxMark checked={index >= 0} />
                  <bdi className="truncate font-medium">@{preset.alias}</bdi>
                  <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                    {preset.model}
                  </span>
                  {index >= 0 && (
                    <span className="text-xs tabular-nums text-muted-foreground">{index + 1}</span>
                  )}
                </span>
              </SelectItem>
            );
          })}
        </SelectPopup>
      </Select>
      {!locked && ids.length > 1 && (
        <div className="flex min-w-0 flex-wrap gap-1">
          {ids.slice(1).map((id, index) => {
            const name = alias(id);
            const move = gt`Move ${{ name }} up`;
            return (
              <Button
                key={id}
                type="button"
                size="compact"
                variant="ghost-muted"
                title={move}
                aria-label={move}
                onClick={() => {
                  const next = [...ids];
                  next.splice(index, 2, id, ids[index]!);
                  save(next);
                }}
              >
                <ArrowUpIcon />
                <bdi className="truncate">{name}</bdi>
              </Button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export function ReviewerHint({
  presets,
  config,
  environmentId,
  current,
}: {
  presets: readonly ModelPreset[];
  config: TaskLoopConfigPatch;
  environmentId: EnvironmentId;
  current?: ModelSelection | undefined;
}) {
  const gt = useGT();
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const instances = useEnvironmentSettings(environmentId, (settings) => settings.providerInstances);
  const developer = presets.find((preset) => preset.id === config.developerPresetId);
  const { reviewerPresetIds } = reviewerPresets(config);
  const reviewers = presets.filter((preset) => reviewerPresetIds.includes(preset.id));
  const canonical = (instanceId: ModelSelection["instanceId"], model: string) => {
    const provider = providers.find((entry) => entry.instanceId === instanceId);
    const available = provider?.models.find(
      (entry) => entry.slug === model || entry.aliases?.includes(model),
    );
    return taskLoopModelName(available?.slug ?? model);
  };
  const author = developer
    ? canonical(developer.providerInstanceId, developer.model)
    : !config.developerPresetId && current
      ? canonical(current.instanceId, current.model)
      : null;
  const same = reviewers.some(
    (preset) => canonical(preset.providerInstanceId, preset.model) === author,
  );
  if (
    !same &&
    !(
      developer &&
      reviewers.some((preset) =>
        presetsShareModelOrProvider(developer, preset, providers, instances),
      )
    )
  )
    return null;
  return (
    <p role="status" className="text-xs text-muted-foreground">
      {same
        ? gt`The developer model helps review the plan but skips code review.`
        : gt`For a second opinion, try a reviewer from a different model family.`}
    </p>
  );
}
