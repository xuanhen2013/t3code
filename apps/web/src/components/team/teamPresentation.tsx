import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { STOCK_CAPABILITY_PROFILES } from "@t3tools/client-runtime/team";
import type {
  EnvironmentId,
  ModelSelection,
  ServerProvider,
  TeamNodeState,
  TeamPublishOutcome,
  TeamRunStatus,
  ThreadId,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { msg, useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  BanIcon,
  BlocksIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  CodeXmlIcon,
  FlaskConicalIcon,
  GitBranchIcon,
  MergeIcon,
  PackageCheckIcon,
  PauseCircleIcon,
  SearchIcon,
  ShieldCheckIcon,
  SkipForwardIcon,
  // oxlint-disable-next-line t3code/no-sparkles-icon -- The custom role glyph is part of the Team Studio role set.
  SparklesIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import type { MessageResolver } from "../../i18n/messages";
import { tickLiveDuration } from "../../lib/tickTextContent";
import { cn } from "../../lib/utils";
import { useRightPanelStore } from "../../rightPanelStore";
import { getDisplayModelName } from "../chat/providerIconUtils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

const roles = {
  research: [
    SearchIcon,
    msg("Researcher"),
    msg("Gather evidence and identify constraints."),
    "bg-info/10 text-info-foreground",
  ],
  architect: [
    BlocksIcon,
    msg("Architect"),
    msg("Design the solution and define interfaces."),
    "bg-primary/10 text-primary",
  ],
  coder: [
    CodeXmlIcon,
    msg("Coder"),
    msg("Implement changes in the workspace."),
    "bg-success/10 text-success-foreground",
  ],
  tester: [
    FlaskConicalIcon,
    msg("Tester"),
    msg("Exercise the changes and report regressions."),
    "bg-warning/10 text-warning-foreground",
  ],
  reviewer: [
    ShieldCheckIcon,
    msg("Reviewer"),
    msg("Review the result for correctness and risk."),
    "bg-destructive/10 text-destructive-foreground",
  ],
} as const;

export function describeRole(id: string, label: string | undefined, m: MessageResolver) {
  const stock = Object.hasOwn(roles, id) ? (id as keyof typeof roles) : null;
  const role = stock ? roles[stock] : null;
  return {
    title:
      stock && role && (!label || label === STOCK_CAPABILITY_PROFILES[stock].label)
        ? m(role[1])
        : label?.trim() || id,
    description: role ? m(role[2]) : m(msg("Custom capability")),
    Icon: role?.[0] ?? SparklesIcon,
    color: role?.[3] ?? "bg-muted text-muted-foreground",
    stock: !!stock,
  };
}

export function RoleIcon({ id, large = false }: { id: string; large?: boolean }) {
  const { Icon, color } = describeRole(id, undefined, useMessages());
  return (
    <span
      aria-hidden
      className={cn(
        "inline-grid shrink-0 place-items-center rounded-lg",
        large ? "size-9" : "size-6",
        color,
      )}
    >
      <Icon className={large ? "size-5" : "size-3.5"} />
    </span>
  );
}

export function describeModel(providers: readonly ServerProvider[], selection: ModelSelection) {
  const provider = providers.find((p) => p.instanceId === selection.instanceId);
  const model = provider?.models.find(
    (row) => row.slug === selection.model || row.aliases?.includes(selection.model),
  );
  const displayName = provider ? resolveProviderInstanceDisplayName(provider) : null;
  const name =
    model && model.name !== model.slug
      ? getDisplayModelName(model)
      : formatModelSlugName(model?.slug ?? selection.model);
  return { provider, displayName, name };
}

export function ModelChip({
  providers,
  selection,
  iconOnly = false,
  showProvider = false,
}: {
  providers: readonly ServerProvider[];
  selection: ModelSelection;
  iconOnly?: boolean;
  showProvider?: boolean;
}) {
  const { provider, displayName, name } = describeModel(providers, selection);
  return (
    <SharedTooltipTrigger
      render={<span className="inline-flex min-w-0 items-center gap-1.5 align-middle" />}
      label={displayName ? displayName + " · " + name : name}
    >
      {provider && displayName ? (
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={displayName}
          accentColor={provider.accentColor}
          size="compact"
        />
      ) : (
        <BlocksIcon className="size-3.5 shrink-0 text-muted-foreground" />
      )}
      {!iconOnly && <span className="truncate">{name}</span>}
      {showProvider && displayName && (
        <span aria-hidden className="ms-auto truncate text-xs text-muted-foreground">
          {displayName}
        </span>
      )}
    </SharedTooltipTrigger>
  );
}

type Tone = "success" | "info" | "warning" | "error" | "outline";
type Stamp = readonly [string, Tone, LucideIcon];
const nodeStatus = {
  running: [msg("Running"), "info", CircleDotIcon],
  blocked: [msg("Blocked"), "warning", CircleAlertIcon],
  succeeded: [msg("Succeeded"), "success", CheckCircle2Icon],
  skipped: [msg("Skipped"), "outline", SkipForwardIcon],
  pending: [msg("Not started"), "outline", CircleDashedIcon],
  cancelled: [msg("Cancelled"), "outline", BanIcon],
  failed: [msg("Failed"), "error", CircleXIcon],
} satisfies Record<TeamNodeState["status"], Stamp>;
const runStatus = {
  planning: [msg("Planning"), "info", BlocksIcon],
  running: nodeStatus.running,
  merging: [msg("Merging"), "info", MergeIcon],
  verifying: [msg("Verifying"), "info", ShieldCheckIcon],
  paused: [msg("Paused"), "warning", PauseCircleIcon],
  paused_conflict: [msg("Merge conflict"), "warning", CircleAlertIcon],
  paused_dirty_parent: [msg("Parent checkout has changes"), "warning", CircleAlertIcon],
  paused_approval: [msg("Waiting for approval"), "warning", PauseCircleIcon],
  completed: [msg("Team completed"), "success", CheckCircle2Icon],
  cancelled: [msg("Team cancelled"), "outline", BanIcon],
  failed: [msg("Team failed"), "error", CircleXIcon],
} satisfies Record<TeamRunStatus, Stamp>;
const outcomes = {
  published: [msg("Published"), "success", PackageCheckIcon],
  partial: [msg("Partially published"), "warning", CircleAlertIcon],
  patch_kept: [msg("Patch kept"), "info", GitBranchIcon],
  conflict: [msg("Merge conflict"), "error", CircleAlertIcon],
  none: [msg("Nothing published"), "outline", BanIcon],
} satisfies Record<TeamPublishOutcome, Stamp>;
function StatusStamp({ value: [label, variant, Icon] }: { value: Stamp }) {
  const m = useMessages();
  return (
    <Badge variant={variant}>
      <Icon />
      {m(label)}
    </Badge>
  );
}
export function RunStatus({ status }: { status: TeamRunStatus }) {
  return <StatusStamp value={runStatus[status]} />;
}
export function PublishOutcome({ outcome }: { outcome: TeamPublishOutcome }) {
  return <StatusStamp value={outcomes[outcome]} />;
}
export function NodeStatus({ status }: { status: TeamNodeState["status"] }) {
  return <StatusStamp value={nodeStatus[status]} />;
}
export function nodeStatusLabel(status: TeamNodeState["status"], m: MessageResolver) {
  return m(nodeStatus[status][0]);
}

export function Elapsed({ start, end }: { start: string | null; end: string | null }) {
  const m = useMessages();
  if (!start) return null;
  const time = Date.parse(start);
  return end ? (
    <span className="tabular-nums">{formatDuration(Math.max(0, Date.parse(end) - time), m)}</span>
  ) : (
    <span className="tabular-nums" ref={tickLiveDuration(time, m)} />
  );
}
export function WorkspaceBadge({ isolated }: { isolated: boolean }) {
  const gt = useGT();
  return (
    <Badge variant="outline" size="sm">
      {isolated ? <GitBranchIcon /> : <UsersIcon />}
      {isolated ? gt`Isolated worktree` : gt`Shared workspace`}
    </Badge>
  );
}
export function studioScrollId(
  environmentId: EnvironmentId,
  run: { parentThreadId: ThreadId; teamId: string },
) {
  return (
    "studio-" + [environmentId, run.parentThreadId, run.teamId].map(encodeURIComponent).join("/")
  );
}
export function OpenStudio({
  environmentId,
  run,
  replay = false,
  attention = false,
}: {
  environmentId: EnvironmentId;
  run: { parentThreadId: ThreadId; teamId: string };
  replay?: boolean;
  attention?: boolean;
}) {
  const gt = useGT();
  return (
    <Button
      size="xs"
      variant={replay ? "outline" : "default"}
      onClick={(event) => {
        useRightPanelStore
          .getState()
          .openTeamStudio(scopeThreadRef(environmentId, run.parentThreadId), {
            coordinatorThreadId: run.parentThreadId,
            teamId: run.teamId,
          });
        if (attention)
          event.currentTarget.ownerDocument
            .getElementById(studioScrollId(environmentId, run))
            ?.scrollTo({ top: 0 });
      }}
    >
      {replay ? gt`Replay in Studio` : gt`Open Studio`}
      <ArrowUpRightIcon />
    </Button>
  );
}
export function formatGateCommand({
  executable,
  args,
}: {
  executable: string;
  args: readonly string[];
}) {
  return [executable, ...args]
    .map((word) =>
      /^[a-zA-Z0-9_@%+,:./=-]+$/.test(word) ? word : "'" + word.replaceAll("'", "'\"'\"'") + "'",
    )
    .join(" ");
}
