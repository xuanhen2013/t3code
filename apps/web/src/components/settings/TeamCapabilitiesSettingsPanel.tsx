import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type CapabilityProfile,
  type EnvironmentId,
  type ModelSelection,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  STOCK_CAPABILITY_PROFILES,
  type EffectiveCapabilityProfile,
} from "@t3tools/client-runtime/team";
import { useGT, msg, useMessages } from "gt-react";
import { ArrowUpIcon, ChevronRightIcon, PlusIcon, XIcon } from "lucide-react";
import { useState } from "react";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "../../state/vcs";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { Input } from "../ui/input";
import { Select, SelectTrigger, SelectItem, SelectPopup } from "../ui/select";
import { Switch } from "../ui/switch";
import { Textarea } from "../ui/textarea";
import { SettingsPageContainer, SettingsSection } from "./settingsLayout";
import {
  canAddCapability,
  capabilityPatch,
  previewCapabilities,
} from "./TeamCapabilitiesSettingsPanel.logic";

const tiers = {
  server_enforced: msg("Server enforced"),
  provider_enforced: msg("Provider enforced"),
  post_run_audit: msg("Post-run audit"),
  advisory_prompt: msg("Advisory only"),
};
const health = {
  ready: msg("Ready"),
  provider_disabled: msg("Provider disabled"),
  unauthenticated: msg("Signed out"),
  provider_error: msg("Provider unavailable"),
  model_unavailable: msg("Model unavailable"),
  fallback_active: msg("Using fallback"),
  no_runnable_model: msg("No available model"),
};
const policies = {
  tools: msg("Tools"),
  runtimeMode: msg("Runtime mode"),
  writePolicy: msg("Write policy"),
  allowedPaths: msg("Allowed paths"),
  instructions: msg("Instructions"),
};
const stockNames = new Map([
  ["research", msg("Research")],
  ["architect", msg("Architect")],
  ["coder", msg("Coder")],
  ["tester", msg("Tester")],
  ["reviewer", msg("Reviewer")],
]);

const AUTO_VALUE = -1;
const UNLISTED_VALUE = -2;

function ModelChoice({
  label,
  providers,
  value,
  onChange,
  fallback = false,
}: {
  label: string;
  providers: readonly ServerProvider[];
  value: ModelSelection | null;
  onChange: (value: ModelSelection | null) => void;
  fallback?: boolean;
}) {
  const gt = useGT();
  const choices = providers.flatMap(({ instanceId, models }) =>
    models.map(({ slug }) => ({ instanceId, model: slug })),
  );
  const index = choices.findIndex(
    (item) => item.instanceId === value?.instanceId && item.model === value.model,
  );
  const unlisted = value !== null && index < 0;
  return (
    <Select
      value={unlisted ? UNLISTED_VALUE : value === null ? AUTO_VALUE : index}
      onValueChange={(next) => {
        if (next === AUTO_VALUE) onChange(null);
        else if (next !== null && choices[next]) onChange(choices[next]);
      }}
    >
      <SelectTrigger size="sm" aria-label={label}>
        <span className="truncate">
          {value ? `${value.instanceId} / ${value.model}` : fallback ? gt`Add fallback` : gt`Auto`}
        </span>
      </SelectTrigger>
      <SelectPopup>
        {!fallback ? <SelectItem value={AUTO_VALUE}>{gt`Auto`}</SelectItem> : null}
        {unlisted ? (
          <SelectItem value={UNLISTED_VALUE} disabled>
            {value.instanceId} / {value.model}
          </SelectItem>
        ) : null}
        {choices.map((item, i) => (
          <SelectItem key={JSON.stringify([item.instanceId, item.model])} value={i}>
            {item.instanceId} / {item.model}
          </SelectItem>
        ))}
      </SelectPopup>
    </Select>
  );
}

function CapabilityPreview({ effective }: { effective: EffectiveCapabilityProfile }) {
  const gt = useGT();
  const m = useMessages();
  const warning =
    effective.profile.enabled &&
    (effective.resolvedModel === null || effective.trail.some((item) => item.health !== "ready"));
  return (
    <div className="space-y-2 rounded-lg bg-muted/50 p-3 text-xs">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{gt`Capability fallback chain`}</span>
        <Badge variant={warning ? "warning" : "secondary"}>
          {effective.profile.enabled ? m(health[effective.health]) : gt`Disabled`}
        </Badge>
      </div>
      <ol className="space-y-1">
        {effective.trail.map(({ selection, health: state }, index) => (
          <li
            key={JSON.stringify([selection, index])}
            className="flex flex-wrap items-center gap-2"
          >
            <span className="tabular-nums text-muted-foreground">{index + 1}</span>
            <span className="min-w-0 break-all font-mono">
              {selection.instanceId} / {selection.model}
            </span>
            <Badge
              variant={
                state !== "ready"
                  ? "warning"
                  : selection === effective.resolvedModel
                    ? "success"
                    : "outline"
              }
            >
              {m(health[state])}
            </Badge>
          </li>
        ))}
      </ol>
      {warning ? (
        <Link
          className="text-primary underline"
          to="/settings/providers"
        >{gt`Open provider settings`}</Link>
      ) : null}
      <p className="pt-1 font-medium">
        {effective.resolvedDriver ? `${effective.resolvedDriver} · ` : null}
        {effective.workspace === "isolated" ? gt`Isolated worktree` : gt`Shared workspace`}
      </p>
      <dl className="flex flex-wrap gap-x-4 gap-y-1">
        {Object.entries(policies).map(([key, title]) => (
          <div className="flex items-center gap-1.5" key={key}>
            <dt>{m(title)}</dt>
            <dd>
              <Badge variant="outline">
                {m(tiers[effective.enforcement[key as keyof typeof policies]])}
              </Badge>
            </dd>
          </div>
        ))}
      </dl>
    </div>
  );
}

interface EditorProps {
  id: string | null;
  profiles: Readonly<Record<string, EffectiveCapabilityProfile>>;
  settings: ServerSettings;
  providers: readonly ServerProvider[];
  projectIds: readonly ProjectId[];
  isGitRepo: boolean;
  disabled: boolean;
  onSave: (id: string, profile: CapabilityProfile | null) => void;
  onClose: () => void;
}

export function CapabilityEditor({
  id,
  profiles,
  settings,
  providers,
  projectIds,
  isGitRepo,
  disabled,
  onSave,
  onClose,
}: EditorProps) {
  const gt = useGT();
  const [slug, setSlug] = useState(id ?? "");
  const initial = id ? profiles[id]?.profile : null;
  const [profile, setProfile] = useState<CapabilityProfile>(
    initial ?? {
      ...STOCK_CAPABILITY_PROFILES.research,
      label: "",
      tools: { browser: false, device: false, delegate: false },
    },
  );
  const [paths, setPaths] = useState(profile.allowedPaths.join("\n"));
  const valid =
    id !== null ||
    (canAddCapability(slug, profiles) &&
      projectIds.every(
        (projectId) =>
          settings.projectSettingsOverrides[projectId]?.capabilityProfiles?.[slug] == null,
      ));
  const previewId = valid ? slug : "new-capability";
  const preview = previewCapabilities(
    settings,
    projectIds[0] ?? null,
    providers,
    isGitRepo,
    capabilityPatch(settings, projectIds, previewId, profile),
  )[previewId];
  const change = (patch: Partial<CapabilityProfile>) =>
    setProfile((current) => ({ ...current, ...patch }));
  const tools = { browser: gt`Browser`, device: gt`Device`, delegate: gt`Delegate` };
  return (
    <div className="space-y-3 px-4 py-3 text-sm">
      <fieldset className="min-w-0 space-y-3" disabled={disabled}>
        <div className="flex flex-wrap items-center justify-between gap-2">
          {id ? (
            <code className="text-xs text-muted-foreground">{id}</code>
          ) : (
            <label className="grid grow gap-1">
              {gt`Capability ID`}
              <Input
                font="mono"
                value={slug}
                aria-invalid={Boolean(slug && !valid)}
                onChange={(event) => setSlug(event.target.value)}
              />
              <span className="text-xs text-muted-foreground">{gt`Use a unique ID of 2–32 lowercase letters, numbers, hyphens or underscores. Start with a letter or number.`}</span>
            </label>
          )}
          <label className="flex items-center gap-2">
            <Switch checked={profile.enabled} onCheckedChange={(enabled) => change({ enabled })} />
            {gt`Enabled`}
          </label>
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="grid gap-1">
            {gt`Label`}
            <Input
              value={profile.label ?? ""}
              onChange={(event) => change({ label: event.target.value })}
            />
          </label>
          <label className="grid gap-1">
            {gt`Description`}
            <Input
              value={profile.description ?? ""}
              onChange={(event) => change({ description: event.target.value })}
            />
          </label>
        </div>
        <div className="grid gap-1.5">
          <span>{gt`Primary model`}</span>
          <ModelChoice
            label={gt`Primary model`}
            providers={providers}
            value={profile.primary}
            onChange={(primary) => change({ primary })}
          />
          {profile.fallbacks.map((selection, index) => (
            <div key={JSON.stringify([selection, index])} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <ModelChoice
                  label={gt`Fallback model`}
                  fallback
                  providers={providers}
                  value={selection}
                  onChange={(next) => {
                    if (next) change({ fallbacks: profile.fallbacks.with(index, next) });
                  }}
                />
              </div>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Move up`}
                disabled={index === 0}
                onClick={() =>
                  change({
                    fallbacks: profile.fallbacks
                      .with(index, profile.fallbacks[index - 1]!)
                      .with(index - 1, selection),
                  })
                }
              >
                <ArrowUpIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={gt`Remove fallback`}
                onClick={() =>
                  change({ fallbacks: profile.fallbacks.filter((_, i) => i !== index) })
                }
              >
                <XIcon />
              </Button>
            </div>
          ))}
          <ModelChoice
            label={gt`Add fallback`}
            fallback
            providers={providers}
            value={null}
            onChange={(next) => {
              if (next) change({ fallbacks: [...profile.fallbacks, next] });
            }}
          />
        </div>
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          <label className="flex items-center gap-2">
            <Checkbox
              checked={profile.workspace === "isolated"}
              onCheckedChange={(checked) => change({ workspace: checked ? "isolated" : "shared" })}
            />
            {gt`Isolated worktree`}
          </label>
          <label className="flex items-center gap-2">
            <Checkbox
              checked={profile.writePolicy === "reject-changes"}
              onCheckedChange={(checked) =>
                change({ writePolicy: checked ? "reject-changes" : "allow" })
              }
            />
            {gt`Reject changes`}
          </label>
        </div>
        <label className="grid gap-1">
          {gt`Allowed paths, one per line`}
          <Textarea
            rows={2}
            value={paths}
            onChange={(event) => {
              const value = event.target.value;
              setPaths(value);
              change({
                allowedPaths: value
                  .split("\n")
                  .map((line) => line.trim())
                  .filter(Boolean),
              });
            }}
          />
        </label>
        <div className="flex flex-wrap gap-4">
          {(["browser", "device", "delegate"] as const).map((key) => (
            <label key={key} className="flex items-center gap-2">
              <Checkbox
                checked={profile.tools[key]}
                onCheckedChange={(checked) =>
                  change({ tools: { ...profile.tools, [key]: checked } })
                }
              />
              {tools[key]}
            </label>
          ))}
        </div>
        <label className="grid gap-1">
          {gt`Instructions`}
          <Textarea
            rows={3}
            value={profile.instructions ?? ""}
            onChange={(event) => change({ instructions: event.target.value })}
          />
        </label>
      </fieldset>
      {preview ? <CapabilityPreview effective={preview} /> : null}
      <div className="flex justify-end gap-2">
        <Button variant="ghost" size="sm" onClick={onClose}>{gt`Cancel`}</Button>
        <Button
          size="sm"
          disabled={!valid || disabled}
          onClick={() => onSave(slug, profile)}
        >{gt`Save`}</Button>
      </div>
    </div>
  );
}

export function TeamCapabilitiesSettingsPanel({
  environmentId,
  projectIds,
  workspaceRoot,
}: {
  environmentId: EnvironmentId;
  projectIds: readonly ProjectId[];
  workspaceRoot: string | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canWrite = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const update = useUpdateEnvironmentSettings(environmentId);
  const repo = useAtomValue(
    workspaceRoot && config?.teamProtocolVersion !== undefined
      ? chatGitStatusAtom(vcsEnvironment.status({ environmentId, input: { cwd: workspaceRoot } }))
      : NO_CHAT_GIT_STATUS_ATOM,
  );
  const [editing, setEditing] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  if (config?.teamProtocolVersion === undefined) return null;
  const { settings, providers, managedPolicy } = config;
  const isGitRepo = !workspaceRoot || repo?.isRepo === true;
  const profiles = previewCapabilities(settings, projectIds[0] ?? null, providers, isGitRepo);
  const locked = (id: string) =>
    isManagedSettingPath(managedPolicy, `capabilityProfiles.${id}`) ||
    projectIds.some((projectId) =>
      isManagedSettingPath(
        managedPolicy,
        `projectSettingsOverrides.${projectId}.capabilityProfiles.${id}`,
      ),
    );
  const onClose = () => setEditing(null);
  const onSave = (id: string, profile: CapabilityProfile | null) => {
    if (!canWrite || locked(id) || saving) return;
    setSaving(true);
    update(capabilityPatch(settings, projectIds, id, profile), {
      onSaved: () => {
        setSaving(false);
        onClose();
      },
      onFailed: () => setSaving(false),
    });
  };
  const props = { profiles, settings, providers, projectIds, isGitRepo, onSave, onClose };
  return (
    <SettingsPageContainer>
      <SettingsSection
        id="team-capabilities"
        title={gt`Team capabilities`}
        description={
          !canWrite
            ? gt`You do not have permission to change these settings.`
            : gt`Auto uses the thread model, environment default or an available provider. File restrictions require an isolated Git worktree.`
        }
        headerAction={
          <Button
            size="sm"
            variant="outline"
            disabled={!canWrite || saving || locked("")}
            onClick={() => setEditing("")}
          >
            <PlusIcon />
            {gt`Add capability`}
          </Button>
        }
      >
        {editing === "" ? (
          <CapabilityEditor {...props} id={null} disabled={!canWrite || saving} />
        ) : null}
        {Object.entries(profiles).map(([id, effective]) => {
          const { profile, resolvedModel } = effective;
          const stock = stockNames.get(id);
          const title =
            stock &&
            (!profile.label ||
              profile.label ===
                STOCK_CAPABILITY_PROFILES[id as keyof typeof STOCK_CAPABILITY_PROFILES].label)
              ? m(stock)
              : profile.label || id;
          const hasOverride = projectIds.length
            ? projectIds.some(
                (projectId) =>
                  settings.projectSettingsOverrides[projectId]?.capabilityProfiles?.[id] != null,
              )
            : Object.hasOwn(settings.capabilityProfiles, id);
          const disabled = !canWrite || saving || locked(id);
          return (
            <div key={id} className="border-b last:border-b-0">
              <div className="flex flex-wrap items-center gap-2 px-4 py-3">
                <button
                  type="button"
                  className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 text-start"
                  aria-expanded={editing === id}
                  disabled={saving}
                  onClick={() => setEditing(editing === id ? null : id)}
                >
                  <ChevronRightIcon className={editing === id ? "size-4 rotate-90" : "size-4"} />
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-medium">{title}</span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {profile.description || id}
                    </span>
                  </span>
                </button>
                {!profile.primary ? <Badge variant="secondary">{gt`Auto`}</Badge> : null}
                <span className="max-w-48 truncate text-xs text-muted-foreground">
                  {resolvedModel?.model}
                </span>
                {locked(id) ? <Badge variant="outline">{gt`Managed`}</Badge> : null}
                {!profile.enabled || effective.health !== "ready" ? (
                  <Badge variant="warning">
                    {profile.enabled ? m(health[effective.health]) : gt`Disabled`}
                  </Badge>
                ) : null}
                {hasOverride ? (
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={disabled}
                    onClick={() => onSave(id, null)}
                  >
                    {projectIds.length
                      ? gt`Reset to environment default`
                      : stock
                        ? gt`Reset`
                        : gt`Delete`}
                  </Button>
                ) : null}
              </div>
              {editing === id ? <CapabilityEditor {...props} id={id} disabled={disabled} /> : null}
            </div>
          );
        })}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
