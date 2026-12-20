import { randomUUID, cn } from "~/lib/utils";
import * as Equal from "effect/Equal";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ModelPreset,
} from "@t3tools/contracts";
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
        <PresetTable key={environment.environmentId} environmentId={environment.environmentId} />
      ) : (
        <p className="text-sm text-muted-foreground">{gt`Connect an environment to set up its providers.`}</p>
      )}
    </SettingsPageContainer>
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
  const disabledReason = useScopedModelDisabledReason(settings, entries);
  const fallback = resolveProjectDefaultProviderModelSelection(providers, settings, null);
  const [pending, setPending] = useState<readonly ModelPreset[] | null>(null);
  const [draft, setDraft] = useState<ModelPreset | null>(null);
  const [editing, setEditing] = useState<{ id: string; alias: string; note: string } | null>(null);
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
  const noteLabel = gt({ context: "short model preset description" })`Note`;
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
          const values =
            editing?.id === id ? editing : { id, alias: preset.alias, note: preset.note ?? "" };
          const alias = values.alias.trim();
          const invalid =
            !normalizePresetAlias(alias) || /[@\p{Cc}\p{Zl}\p{Zp}]/u.test(alias.normalize("NFKC"));
          const duplicate = presets.some(
            (other) =>
              other.id !== id && normalizePresetAlias(other.alias) === normalizePresetAlias(alias),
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
            if (alias !== preset.alias || values.note !== (preset.note ?? ""))
              persist({ alias, note: values.note });
          };
          const label = unavailable ? gt`Unavailable · ${{ model }}` : undefined;
          return (
            <div
              key={id}
              className="grid min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 py-3 @[600px]:grid-cols-[minmax(7rem,1fr)_minmax(0,2fr)_minmax(7rem,1fr)_auto]"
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
                        value={values.alias}
                        aria-invalid={duplicate || invalid}
                        autoFocus={draft?.id === id}
                        onChange={(e) =>
                          setEditing({
                            ...values,
                            alias: Array.from(e.target.value).slice(0, 24).join(""),
                          })
                        }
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
                          : gt`Enter an alias without @.`}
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
                  <div className="col-start-1 min-w-0 @[600px]:col-start-auto">
                    <Input
                      size="compact"
                      aria-label={noteLabel}
                      placeholder={noteLabel}
                      value={values.note}
                      onChange={(e) =>
                        setEditing({
                          ...values,
                          note: Array.from(e.target.value).slice(0, 80).join(""),
                        })
                      }
                      onBlur={commit}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" && !e.nativeEvent.isComposing) e.currentTarget.blur();
                      }}
                    />
                  </div>
                  <div className="col-start-2 row-start-1 @[600px]:col-start-4">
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
                  <span className="truncate text-muted-foreground">{preset.note}</span>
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
