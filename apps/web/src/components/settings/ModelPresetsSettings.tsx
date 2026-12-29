import { randomUUID, cn } from "~/lib/utils";
import * as Equal from "effect/Equal";
import { presetsShareModelOrProvider } from "@t3tools/client-runtime/provider-models";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { isValidPresetAlias, type ModelPreset } from "@t3tools/contracts/settings";
import { reviewerPresets } from "@t3tools/contracts/taskLoop";
import { ReviewerPicker } from "../taskLoop/ReviewerPicker";
import { normalizeSelectionOptions } from "@t3tools/shared/model";
import { normalizePresetAlias } from "@t3tools/shared/modelPresets";
import { useGT } from "gt-react";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { useState } from "react";
import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "~/hooks/useSettings";
import { getCustomModelOptionsByInstance } from "~/modelSelection";
import {
  providerInstanceEntriesFor,
  resolveProjectDefaultProviderModelSelection,
} from "~/providerInstances";
import { getProviderModelCapabilities } from "~/providerModels";
import { useEnvironmentProvidersIgnoringCheckedAt } from "~/state/environments";
import { useManagedPolicy } from "~/state/managedPolicy";
import { EMPTY_SERVER_PROVIDERS } from "~/state/server";
import { useEnvironmentScope } from "~/state/session";
import { ProviderModelPicker } from "../chat/ProviderModelPicker";
import { TraitsPicker } from "../chat/TraitsPicker";
import { modelPresetSummary } from "../chat/modelPresetSummary";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { useSettingsScope } from "./SettingsScopeContext";
import {
  SettingsPageContainer,
  SettingsSection,
  SETTINGS_PICKER_TRIGGER_CLASSNAME,
} from "./settingsLayout";
import { useScopedModelDisabledReason } from "./useScopedModelAvailability";

export function ModelPresetsSettings() {
  const { environment } = useSettingsScope();
  const gt = useGT();
  return (
    <SettingsPageContainer>
      {environment ? (
        <>
          <DefaultPartners environmentId={environment.environmentId} />
          <PresetTable key={environment.environmentId} environmentId={environment.environmentId} />
        </>
      ) : (
        <p className="text-sm text-muted-foreground">{gt`Connect an environment to set up its providers.`}</p>
      )}
    </SettingsPageContainer>
  );
}

function DefaultPartners({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const { modelPresets, taskLoopDefaults, providerInstances } =
    useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const policy = useManagedPolicy(environmentId);
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const locked = (field: keyof typeof taskLoopDefaults) =>
    !canWrite || isManagedSettingPath(policy, `taskLoopDefaults.${field}`);
  const developer = modelPresets.find((preset) => preset.id === taskLoopDefaults.developerPresetId);
  const { reviewerPresetIds } = reviewerPresets(taskLoopDefaults);
  const same =
    developer &&
    modelPresets.some(
      (p) =>
        reviewerPresetIds.includes(p.id) &&
        presetsShareModelOrProvider(developer, p, providers, providerInstances),
    );
  const reviewLabel = gt`Review mode`;
  const automatic = gt`Auto (current chat model)`;
  const developerLabel = gt`Developer`;
  return (
    <SettingsSection id="default-partners" title={gt`Default development and review partners`}>
      <div className="@container space-y-3 px-3 py-3 sm:px-4">
        <div className="grid min-w-0 gap-3 @[500px]:grid-cols-2 @[720px]:grid-cols-3">
          <div className="min-w-0 space-y-1.5">
            <div className="text-xs font-medium">{developerLabel}</div>
            <Select
              value={developer?.id ?? ""}
              disabled={locked("developerPresetId") || modelPresets.length === 0}
              onValueChange={(id) => {
                if (id !== null) update({ taskLoopDefaults: { developerPresetId: id || null } });
              }}
            >
              <SelectTrigger
                size="sm"
                aria-label={developerLabel}
                title={developer?.model ?? automatic}
              >
                <SelectValue>{developer ? `@${developer.alias}` : automatic}</SelectValue>
              </SelectTrigger>
              <SelectPopup>
                <SelectItem value="">{automatic}</SelectItem>
                {modelPresets.map((preset) => (
                  <SelectItem key={preset.id} value={preset.id} label={preset.alias}>
                    <span className="font-medium">@{preset.alias}</span>
                    <span className="ms-2 text-xs text-muted-foreground">{preset.model}</span>
                  </SelectItem>
                ))}
              </SelectPopup>
            </Select>
          </div>
          <ReviewerPicker
            presets={modelPresets}
            config={taskLoopDefaults}
            locked={locked("reviewerPresetIds")}
            onChange={(patch) => update({ taskLoopDefaults: patch })}
          />
          <div className="min-w-0 space-y-1.5 @[500px]:col-span-2 @[720px]:col-span-1">
            <div className="text-xs font-medium">{reviewLabel}</div>
            <RadioGroup
              aria-label={reviewLabel}
              disabled={locked("reviewMode")}
              value={taskLoopDefaults.reviewMode}
              onValueChange={(reviewMode) => {
                if (reviewMode === "auto" || reviewMode === "manual")
                  update({ taskLoopDefaults: { reviewMode } });
              }}
            >
              <div className="flex flex-wrap gap-x-4 gap-y-1.5 text-xs">
                <label className="flex items-center gap-2">
                  <Radio value="auto" />
                  {gt`Fix automatically (up to 2 rounds)`}
                </label>
                <label className="flex items-center gap-2">
                  <Radio value="manual" />
                  {gt`Let me choose fixes each round`}
                </label>
              </div>
            </RadioGroup>
          </div>
        </div>
        {modelPresets.length === 0 ? (
          <p className="text-xs text-muted-foreground">{gt`Add a preset below to choose a development or review partner.`}</p>
        ) : same ? (
          <p
            role="status"
            className="text-xs text-muted-foreground"
          >{gt`For a second opinion, try a reviewer from a different model family.`}</p>
        ) : null}
      </div>
    </SettingsSection>
  );
}

function PresetTable({ environmentId }: { environmentId: EnvironmentId }) {
  const gt = useGT();
  const settings = useEnvironmentSettings(environmentId);
  const update = useUpdateEnvironmentSettings(environmentId);
  const policy = useManagedPolicy(environmentId);
  const canWrite =
    useEnvironmentScope(environmentId, AuthSettingsWriteScope) &&
    !(policy && isManagedSettingPath(policy, "modelPresets"));
  const providers =
    useEnvironmentProvidersIgnoringCheckedAt().get(environmentId) ?? EMPTY_SERVER_PROVIDERS;
  const entries = providerInstanceEntriesFor(providers, settings, null);
  const options = getCustomModelOptionsByInstance(settings, providers);
  const disabledReason = useScopedModelDisabledReason("defaultModelSelection", settings, entries);
  const fallback = resolveProjectDefaultProviderModelSelection(providers, settings, null);
  const [pending, setPending] = useState<readonly ModelPreset[] | null>(null);
  const [draft, setDraft] = useState<ModelPreset | null>(null);
  const [editing, setEditing] = useState<{ id: string; alias: string } | null>(null);
  // A write receipt can arrive before the settings stream. Keep using the full local table
  // until the stream catches up so a second field edit cannot undo the first one.
  if (pending && Equal.equals(pending, settings.modelPresets)) setPending(null);
  const presets = pending ?? settings.modelPresets;
  const rows = draft && canWrite ? [...presets, draft] : presets;
  const save = (next: readonly ModelPreset[]) => {
    if (!canWrite) return;
    setPending(next);
    const settle = () => setPending((current) => (current === next ? null : current));
    update({ modelPresets: next }, { onFailed: settle });
  };
  const aliasLabel = gt({ context: "model preset name" })`Alias`;
  return (
    <SettingsSection
      id="model-presets"
      title={gt`Model presets`}
      variant="plain"
      description={gt`Type @ and an alias in chat to suggest a model for a subagent.`}
    >
      <div className="@container divide-y divide-border/60">
        {rows.map((preset) => {
          const { id, providerInstanceId, model } = preset;
          const active = entries.find((item) => item.instanceId === providerInstanceId);
          const unavailable =
            !active?.isAvailable ||
            !active.enabled ||
            !options
              .get(providerInstanceId)
              ?.some((item) => item.slug === model && !item.isUnavailable) ||
            !!disabledReason(providerInstanceId, model);
          const alias = editing?.id === id ? editing.alias : preset.alias;
          const invalid = !isValidPresetAlias(alias);
          const duplicate =
            !invalid &&
            presets.some(
              (other) =>
                other.id !== id &&
                normalizePresetAlias(other.alias) === normalizePresetAlias(alias),
            );
          const persist = (patch: Partial<ModelPreset>) => {
            const next = { ...preset, ...patch };
            if (draft?.id === id && !next.alias) {
              setDraft(next);
              return;
            }
            if (draft?.id === id) setDraft(null);
            save(rows.map((row) => (row.id === id ? next : row)).filter((row) => row.alias));
          };
          const commit = () => {
            if (editing?.id !== id || duplicate || invalid) return;
            setEditing(null);
            if (alias !== preset.alias) persist({ alias });
          };
          const label = unavailable ? gt`Unavailable · ${{ model }}` : undefined;
          return (
            <div
              key={id}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-3 @[600px]:grid-cols-[minmax(9rem,14rem)_minmax(0,1fr)_auto] @[600px]:gap-3"
            >
              {canWrite ? (
                <>
                  <div className="min-w-0">
                    <label className="flex min-w-0 items-center gap-1 text-sm text-muted-foreground">
                      @
                      <Input
                        size="compact"
                        aria-label={aliasLabel}
                        placeholder={aliasLabel}
                        value={alias}
                        aria-invalid={duplicate || invalid}
                        autoFocus={draft?.id === id}
                        onChange={(e) => setEditing({ id, alias: e.target.value })}
                        onBlur={commit}
                        onKeyDown={(e) => {
                          if (e.key === "Enter" && !e.nativeEvent.isComposing)
                            e.currentTarget.blur();
                        }}
                      />
                    </label>
                    {duplicate || (invalid && editing?.id === id) ? (
                      <p role="alert" className="mt-1 text-xs text-destructive">
                        {duplicate
                          ? gt`This alias is already in use.`
                          : gt`Use 1–24 letters, numbers, underscores, or hyphens.`}
                      </p>
                    ) : null}
                  </div>
                  <div className="col-start-1 flex min-w-0 flex-wrap items-center gap-1 @[600px]:col-start-auto">
                    <ProviderModelPicker
                      environmentId={environmentId}
                      activeInstanceId={providerInstanceId}
                      model={model}
                      lockedProvider={null}
                      instanceEntries={entries}
                      modelOptionsByInstance={options}
                      triggerAriaLabel={gt`Model`}
                      triggerClassName={cn(
                        SETTINGS_PICKER_TRIGGER_CLASSNAME,
                        unavailable && "text-warning",
                      )}
                      getModelDisabledReason={disabledReason}
                      {...(label ? { triggerLabel: label } : {})}
                      onInstanceModelChange={(instanceId, slug) => {
                        const entry = entries.find((item) => item.instanceId === instanceId);
                        if (!entry || disabledReason(instanceId, slug)) return;
                        const selection = normalizeSelectionOptions(
                          { instanceId, model: slug, options: preset.options },
                          entry.driverKind,
                          getProviderModelCapabilities(entry.models, slug, entry.driverKind),
                        );
                        persist({
                          providerInstanceId: instanceId,
                          model: slug,
                          options: selection.options ?? [],
                        });
                      }}
                    />
                    {unavailable ? (
                      <span aria-hidden className="size-2 rounded-full bg-warning" />
                    ) : active ? (
                      <TraitsPicker
                        provider={active.driverKind}
                        models={active.models}
                        model={model}
                        modelOptions={preset.options}
                        closeOnClick={false}
                        allowPromptInjectedEffort={false}
                        triggerClassName={SETTINGS_PICKER_TRIGGER_CLASSNAME}
                        onModelOptionsChange={(options) => persist({ options: options ?? [] })}
                      />
                    ) : null}
                  </div>
                  <div className="col-start-2 row-start-1 @[600px]:col-start-3">
                    <Button
                      variant="ghost"
                      size="icon-xs"
                      aria-label={gt`Delete preset`}
                      onClick={() => {
                        if (editing?.id === id) setEditing(null);
                        if (draft?.id === id) setDraft(null);
                        else save(presets.filter((row) => row.id !== id));
                      }}
                    >
                      <Trash2Icon />
                    </Button>
                  </div>
                </>
              ) : (
                <>
                  <span className="truncate">@{preset.alias}</span>
                  <span className={unavailable ? "truncate text-warning" : "truncate"}>
                    {label ?? modelPresetSummary(preset)}
                  </span>
                </>
              )}
            </div>
          );
        })}
      </div>
      {canWrite ? (
        <div className="mt-2">
          <Button
            variant="outline"
            size="sm"
            disabled={!fallback || !!draft}
            onClick={() => {
              if (!fallback) return;
              setDraft({
                id: randomUUID(),
                alias: "",
                providerInstanceId: fallback.instanceId,
                model: fallback.model,
                options: fallback.options ?? [],
              });
            }}
          >
            <PlusIcon />
            {gt`Add preset`}
          </Button>
          {!fallback ? (
            <p className="mt-2 text-sm text-muted-foreground">{gt`No providers available`}</p>
          ) : null}
        </div>
      ) : (
        <p className="text-xs text-muted-foreground">{gt({ context: "permission" })`Read only`}</p>
      )}
    </SettingsSection>
  );
}
