import { useAtomValue } from "@effect/atom-react";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type EnvironmentId,
  type ProjectId,
  type ServerSettings,
  type ServerSettingsPatch,
  type WorkbenchPreferences,
} from "@t3tools/contracts";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { useGT } from "gt-react";
import { NetworkIcon, ShieldCheckIcon } from "lucide-react";
import { useState } from "react";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { Badge } from "../ui/badge";
import { Textarea } from "../ui/textarea";
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import { ModelChoice } from "../workbench/ModelChoice";
import { readyModels, isReadOnlyModel } from "../workbench/modelPool";
import { SettingsPageContainer, SettingsSection, SettingsRow } from "./settingsLayout";

type Overrides = NonNullable<
  ServerSettings["projectSettingsOverrides"][ProjectId]["workbenchPreferences"]
>;
function preferencesPatch(
  settings: ServerSettings,
  ids: readonly ProjectId[],
  change: Overrides,
): ServerSettingsPatch {
  if (!ids.length) {
    const current = settings.workbenchPreferences;
    return {
      workbenchPreferences: {
        ...current,
        ...change,
        models: { ...current.models, ...change.models },
      },
    };
  }
  return {
    projectSettingsOverrides: Object.fromEntries(
      ids.map((id) => {
        const project = settings.projectSettingsOverrides[id];
        const previous = project?.workbenchPreferences;
        return [
          id,
          {
            ...project,
            workbenchPreferences: {
              ...previous,
              ...change,
              ...(change.models ? { models: { ...previous?.models, ...change.models } } : {}),
            },
          },
        ];
      }),
    ),
  };
}

export function OrchestrationSettingsPanel({
  environmentId,
  projectIds,
}: {
  environmentId: EnvironmentId;
  projectIds: readonly ProjectId[];
}) {
  const gt = useGT();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useUpdateEnvironmentSettings(environmentId);
  const [saving, setSaving] = useState(false);
  const [draft, setDraft] = useState<string | null>(null);
  if (config?.workbenchProtocolVersion !== 1) return null;
  const { settings, managedPolicy } = config;
  const preferences = resolveProjectSettings(settings, projectIds[0] ?? null).settings
    .workbenchPreferences;
  const pools = (projectIds.length ? projectIds : [null]).map((id) => readyModels(config, id));
  const executionPool = (pools[0] ?? []).filter(({ selection }) =>
    pools.every((rows) =>
      rows.some(
        (p) =>
          p.selection.instanceId === selection.instanceId && p.selection.model === selection.model,
      ),
    ),
  );
  const pool = executionPool.filter(isReadOnlyModel);
  const publishers = [
    ...new Set(pool.flatMap((p) => (p.identity.publisher ? [p.identity.publisher] : []))),
  ];
  const managed =
    isManagedSettingPath(managedPolicy, "workbenchPreferences") ||
    projectIds.some((id) =>
      isManagedSettingPath(
        managedPolicy,
        "projectSettingsOverrides." + id + ".workbenchPreferences",
      ),
    );
  const disabled = managed || !canWrite || saving;
  const change = (patch: Overrides) => {
    if (disabled) return;
    setSaving(true);
    update(preferencesPatch(settings, projectIds, patch), {
      onSaved: () => {
        setSaving(false);
        if (patch.habits !== undefined) setDraft(null);
      },
      onFailed: () => setSaving(false),
    });
  };
  const slots = {
    execute: gt`Execute`,
    challenge: gt`Challenge and audit`,
    explore: gt`Explore`,
  } satisfies Record<keyof WorkbenchPreferences["models"], string>;
  const scoped = { serverScoped: true, settingKeys: ["workbenchPreferences"] as const };
  return (
    <SettingsPageContainer>
      <SettingsSection id="orchestration" title={gt`Orchestration`} icon={<NetworkIcon />}>
        {(Object.keys(slots) as (keyof typeof slots)[]).map((slot) => (
          <SettingsRow
            key={slot}
            {...scoped}
            settingField={"models." + slot}
            title={slots[slot]}
            control={
              <div className="w-48 max-w-[45vw]">
                <ModelChoice
                  pool={slot === "execute" ? executionPool : pool}
                  label={slots[slot]}
                  disabled={disabled}
                  value={preferences.models[slot]}
                  onChange={(model) => change({ models: { [slot]: model } })}
                />
              </div>
            }
          />
        ))}
        <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-xs text-muted-foreground">
          <span
            className={
              publishers.length > 1
                ? "size-1.5 rounded-full bg-success"
                : "size-1.5 rounded-full bg-warning"
            }
          />
          {publishers.length > 1 ? gt`Ready publishers` : gt`Cross-publisher diversity unavailable`}
          {publishers.map((name) => {
            const families = [
              ...new Set(
                pool.flatMap(({ identity }) =>
                  identity.publisher === name && identity.family ? [identity.family] : [],
                ),
              ),
            ];
            return (
              <Badge key={name} variant="outline" size="sm" className="max-w-full">
                <span className="truncate">{name}</span>
                {families.length > 0 && (
                  <span className="truncate text-muted-foreground">· {families.join(", ")}</span>
                )}
              </Badge>
            );
          })}
        </div>
        <SettingsRow
          {...scoped}
          title={gt`Model diversity`}
          settingField="diversity"
          control={
            <ToggleGroup
              aria-label={gt`Model diversity`}
              disabled={disabled}
              value={[preferences.diversity]}
              onValueChange={([value]) => {
                if (value === "prefer" || value === "require") change({ diversity: value });
              }}
            >
              <Toggle value="prefer">{gt`Prefer`}</Toggle>
              <Toggle value="require">{gt`Require`}</Toggle>
            </ToggleGroup>
          }
        />
        <SettingsRow {...scoped} title={gt`Working conventions`} settingField="habits">
          <Textarea
            rows={1}
            size="sm"
            maxLength={2048}
            aria-label={gt`Working conventions`}
            disabled={disabled}
            value={draft ?? preferences.habits ?? ""}
            placeholder={gt`Optional`}
            onChange={(e) => setDraft(e.target.value)}
            onBlur={() => {
              if (draft !== null && draft !== (preferences.habits ?? "")) change({ habits: draft });
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                e.currentTarget.blur();
              }
            }}
          />
        </SettingsRow>
      </SettingsSection>
      <div className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
        <ShieldCheckIcon className="mt-0.5 size-4 shrink-0" />
        <p>
          {managedPolicy && (
            <strong>
              {managedPolicy.organization}
              {managedPolicy.limits?.maxRuntimeMode
                ? " · " + managedPolicy.limits.maxRuntimeMode
                : ""}{" "}
            </strong>
          )}
          {gt`Council and Probe only use providers that enforce read-only access (Codex, Claude and Antigravity). Builds run in isolated worktrees. Models work independently within each round. Publishing requires your approval.`}
        </p>
      </div>
    </SettingsPageContainer>
  );
}
