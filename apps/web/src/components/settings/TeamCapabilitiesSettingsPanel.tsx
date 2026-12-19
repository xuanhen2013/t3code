import { useAtomValue } from "@effect/atom-react";
import { Link } from "@tanstack/react-router";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type CapabilityProfile,
  type EnvironmentId,
  type ProjectId,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";
import {
  STOCK_CAPABILITY_PROFILES,
  type EffectiveCapabilityProfile,
} from "@t3tools/client-runtime/team";
import * as Equal from "effect/Equal";
import { useGT, msg, useMessages } from "gt-react";
import {
  ChevronRightIcon,
  PlusIcon,
  ShieldCheckIcon,
  GlobeIcon,
  SmartphoneIcon,
  NetworkIcon,
  GitBranchIcon,
  UsersIcon,
  FilePenLineIcon,
  FileLock2Icon,
  LockKeyholeIcon,
  type LucideIcon,
} from "lucide-react";
import { useState } from "react";
import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { useEnvironmentScope } from "../../state/session";
import { serverEnvironment } from "../../state/server";
import { chatGitStatusAtom, NO_CHAT_GIT_STATUS_ATOM, vcsEnvironment } from "../../state/vcs";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { cn } from "../../lib/utils";
import { describeRole, ModelChip, RoleIcon, WorkspaceBadge } from "../team/teamPresentation";
import { TeamModelChain } from "./TeamModelChain";
import { Input } from "../ui/input";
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
function CapabilityPreview({
  effective,
  providers,
  isGitRepo,
}: {
  effective: EffectiveCapabilityProfile;
  providers: readonly ServerProvider[];
  isGitRepo: boolean;
}) {
  const gt = useGT(),
    m = useMessages();
  const warning =
    effective.profile.enabled &&
    (effective.resolvedModel === null || effective.trail.some((item) => item.health !== "ready"));
  return (
    <section
      aria-label={gt`Effective settings`}
      className="space-y-2.5 rounded-xl border bg-card p-3 text-xs"
    >
      <header className="flex flex-wrap items-center gap-2">
        <ShieldCheckIcon className="size-4 text-success-foreground" />
        <h4 className="me-auto font-medium">{gt`Effective settings`}</h4>
        <WorkspaceBadge isolated={effective.workspace === "isolated"} />
        <Badge variant={warning ? "warning" : effective.profile.enabled ? "success" : "outline"}>
          {effective.profile.enabled ? m(health[effective.health]) : gt`Disabled`}
        </Badge>
      </header>
      {effective.trail.length > 0 && (
        <div className="flex flex-wrap gap-2">
          {effective.trail.map(({ selection, health: state }, i) => (
            <div
              key={JSON.stringify([selection, i])}
              className="inline-flex min-w-0 items-center gap-1.5 rounded-md border bg-muted/20 px-2 py-1"
            >
              <span className="tabular-nums text-muted-foreground">{i + 1}</span>
              <ModelChip selection={selection} providers={providers} />
              <Badge
                size="sm"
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
            </div>
          ))}
        </div>
      )}
      {warning && (
        <Link
          className="text-primary underline"
          to="/settings/providers"
        >{gt`Open provider settings`}</Link>
      )}
      {!isGitRepo ? (
        <p className="text-warning-foreground">{gt`No Git repository detected. File restrictions are advisory in a shared workspace.`}</p>
      ) : effective.workspace !== effective.profile.workspace ? (
        <p className="text-info-foreground">{gt`File restrictions require an isolated Git worktree.`}</p>
      ) : null}
      <dl className="flex flex-wrap gap-x-4 gap-y-1.5 border-t pt-2.5">
        {Object.entries(policies).map(([key, title]) => {
          const tier = effective.enforcement[key as keyof typeof policies];
          return (
            <div className="flex items-center gap-1.5" key={key}>
              <dt className="text-muted-foreground">{m(title)}</dt>
              <dd>
                <Badge
                  size="sm"
                  variant={
                    tier === "advisory_prompt"
                      ? "warning"
                      : tier === "post_run_audit"
                        ? "info"
                        : tier === "server_enforced"
                          ? "success"
                          : "outline"
                  }
                >
                  {m(tiers[tier])}
                </Badge>
              </dd>
            </div>
          );
        })}
      </dl>
    </section>
  );
}
function Segments<T extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: T;
  choices: readonly (readonly [T, string, LucideIcon])[];
  onChange: (value: T) => void;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="grid min-w-0 grid-cols-2 gap-0.5 rounded-lg border bg-muted/50 p-0.5"
    >
      {choices.map(([key, title, Icon]) => (
        <button
          type="button"
          key={key}
          aria-pressed={value === key}
          onClick={() => onChange(key)}
          className="flex cursor-pointer items-center justify-center gap-1 rounded-md px-1 py-1.5 text-xs text-muted-foreground enabled:hover:text-foreground disabled:cursor-default disabled:opacity-60 aria-pressed:bg-card aria-pressed:font-medium aria-pressed:text-foreground aria-pressed:shadow-xs"
        >
          <Icon className="size-3.5 shrink-0" />
          {title}
        </button>
      ))}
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
  locked?: (id: string) => boolean;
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
  locked,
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
  const managed = locked?.(slug);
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
  const tools = {
    browser: [GlobeIcon, gt`Browser`],
    device: [SmartphoneIcon, gt`Device`],
    delegate: [NetworkIcon, gt`Delegate`],
  } as const;
  const m = useMessages();
  const role = describeRole(slug, undefined, m);
  const stockLabel = role.stock
    ? STOCK_CAPABILITY_PROFILES[slug as keyof typeof STOCK_CAPABILITY_PROFILES].label
    : null;
  return (
    <div className="@container space-y-3 border-t bg-muted/20 px-4 py-3 text-sm">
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
        <div className="grid gap-3 @[480px]:grid-cols-[1fr_2fr]">
          <label className="grid gap-1">
            {gt`Label`}
            <Input
              placeholder={role.stock ? role.title : gt`Name this role`}
              value={profile.label === stockLabel ? "" : (profile.label ?? "")}
              onChange={(event) => change({ label: event.target.value })}
            />
          </label>
          <label className="grid gap-1">
            {gt`Description`}
            <Input
              placeholder={role.stock ? role.description : gt`What should this role handle?`}
              value={profile.description ?? ""}
              onChange={(event) => change({ description: event.target.value })}
            />
          </label>
        </div>
        <TeamModelChain
          providers={providers}
          profile={profile}
          change={change}
          disabled={disabled}
        />
        <section className="space-y-3 rounded-xl border bg-card p-3">
          <h4 className="font-medium">{gt`Workspace and permissions`}</h4>
          <div className="grid gap-2 @[590px]:grid-cols-2">
            <Segments
              label={gt`Workspace`}
              value={profile.workspace}
              choices={[
                ["isolated", gt`Isolated worktree`, GitBranchIcon],
                ["shared", gt`Shared workspace`, UsersIcon],
              ]}
              onChange={(workspace) => change({ workspace })}
            />
            <Segments
              label={gt`Write policy`}
              value={profile.writePolicy}
              choices={[
                ["allow", gt`Allow edits`, FilePenLineIcon],
                ["reject-changes", gt`Read-only`, FileLock2Icon],
              ]}
              onChange={(writePolicy) => change({ writePolicy })}
            />
          </div>
          <div className="flex flex-wrap gap-1.5">
            {(["browser", "device", "delegate"] as const).map((key) => {
              const [Icon, title] = tools[key];
              return (
                <button
                  type="button"
                  key={key}
                  aria-pressed={profile.tools[key]}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs text-muted-foreground enabled:hover:bg-muted disabled:opacity-60 aria-pressed:border-info/40 aria-pressed:bg-info/10 aria-pressed:text-info-foreground"
                  onClick={() =>
                    change({ tools: { ...profile.tools, [key]: !profile.tools[key] } })
                  }
                >
                  <Icon className="size-3.5" />
                  {title}
                </button>
              );
            })}
          </div>
          <label className="grid gap-1">
            {gt`Allowed paths, one per line`}
            <Textarea
              rows={2}
              placeholder={gt`Leave empty to allow all paths`}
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
          <label className="grid gap-1">
            {gt`Instructions`}
            <Textarea
              rows={2}
              placeholder={gt`Add guidance for this role`}
              value={profile.instructions ?? ""}
              onChange={(event) => change({ instructions: event.target.value })}
            />
          </label>
        </section>
      </fieldset>
      {preview ? (
        <CapabilityPreview effective={preview} providers={providers} isGitRepo={isGitRepo} />
      ) : null}
      <div className="flex justify-end gap-2">
        {managed && !id && <Badge variant="warning">{gt`Managed`}</Badge>}
        <Button variant="ghost" size="sm" onClick={onClose}>{gt`Cancel`}</Button>
        <Button
          size="sm"
          disabled={!valid || disabled || managed}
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
  const catalogs = (projectIds.length ? projectIds : [null]).map((projectId) =>
    previewCapabilities(settings, projectId, providers, isGitRepo),
  );
  const profiles: EditorProps["profiles"] = Object.fromEntries(
    catalogs.toReversed().flatMap((catalog) => Object.entries(catalog)),
  );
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
  const props = { profiles, settings, providers, projectIds, isGitRepo, locked, onSave, onClose };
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
          const { title, stock, description } = describeRole(id, profile.label, m);
          const different = catalogs.some(
            (catalog) => !Equal.equals(catalog[id]?.profile, profile),
          );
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
                  className="flex min-w-0 flex-1 basis-48 cursor-pointer items-center gap-2.5 text-start"
                  aria-expanded={editing === id}
                  disabled={saving}
                  onClick={() => setEditing(editing === id ? null : id)}
                >
                  <RoleIcon id={id} large />
                  <span className="min-w-0 flex-1">
                    <span className="flex items-baseline gap-2">
                      <span className="truncate text-sm font-medium">{title}</span>
                      <code className="truncate text-2xs text-muted-foreground">{id}</code>
                    </span>
                    <span className="block truncate text-xs text-muted-foreground">
                      {profile.description || description}
                    </span>
                  </span>
                  <ChevronRightIcon
                    className={cn(
                      "size-3.5 shrink-0 text-muted-foreground",
                      editing === id && "rotate-90",
                    )}
                  />
                </button>
                <div className="ms-auto flex min-w-0 flex-wrap items-center justify-end gap-2 text-xs">
                  {different ? (
                    <Badge variant="warning">{gt`Varies by project`}</Badge>
                  ) : projectIds.length && !hasOverride ? (
                    <Badge variant="outline">{gt`Inherited`}</Badge>
                  ) : null}
                  {locked(id) && (
                    <Badge variant="outline">
                      <LockKeyholeIcon />
                      {gt`Managed`}
                    </Badge>
                  )}
                  <span className="inline-flex max-w-48 items-center gap-1.5">
                    {!profile.primary && <Badge size="sm" variant="outline">{gt`Auto`}</Badge>}
                    {resolvedModel && <ModelChip providers={providers} selection={resolvedModel} />}
                  </span>
                  <span
                    aria-label={m(health[effective.health])}
                    className="inline-flex items-center gap-1.5 text-muted-foreground"
                  >
                    <span
                      className={cn(
                        "size-1.5 rounded-full",
                        !profile.enabled
                          ? "bg-muted-foreground/50"
                          : effective.health === "ready"
                            ? "bg-success"
                            : "bg-warning",
                      )}
                    />
                    {profile.enabled
                      ? effective.health === "ready"
                        ? gt`Enabled`
                        : m(health[effective.health])
                      : gt`Disabled`}
                  </span>
                </div>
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
              {editing === id && different && (
                <p className="px-4 pb-3 text-xs text-warning-foreground">{gt`Projects use different profiles. Saving applies this profile to all selected projects.`}</p>
              )}
              {editing === id ? <CapabilityEditor {...props} id={id} disabled={disabled} /> : null}
            </div>
          );
        })}
      </SettingsSection>
    </SettingsPageContainer>
  );
}
