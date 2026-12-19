import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import type {
  ModelSelection,
  ServerProvider,
  TeamNodeState,
  TeamPublishOutcome,
  TeamRunStatus,
} from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useState } from "react";
import { msg, useGT, useMessages } from "gt-react";
import {
  BanIcon,
  BlocksIcon,
  CheckCircle2Icon,
  CircleAlertIcon,
  CircleDashedIcon,
  CircleDotIcon,
  CircleXIcon,
  GitBranchIcon,
  MergeIcon,
  PackageCheckIcon,
  PauseCircleIcon,
  ShieldCheckIcon,
  SkipForwardIcon,
  UsersIcon,
  type LucideIcon,
} from "lucide-react";
import type { MessageResolver } from "../../../i18n/messages";
import { tickLiveDuration } from "../../../lib/tickTextContent";
import { getDisplayModelName } from "../../chat/providerIconUtils";
import { SharedTooltipTrigger } from "../../ui/shared-tooltip";
import { ProviderInstanceIcon } from "../../chat/ProviderInstanceIcon";
import { Badge } from "../../ui/badge";

export function WorkerIcon() {
  return <BlocksIcon className="size-4 shrink-0 text-info-foreground" />;
}
function describeModel(providers: readonly ServerProvider[], selection: ModelSelection) {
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
  completed: [msg("Completed"), "success", CheckCircle2Icon],
  cancelled: [msg("Cancelled"), "outline", BanIcon],
  failed: [msg("Failed"), "error", CircleXIcon],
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
export function useTeamVisibility() {
  const [visible, setVisible] = useState(false);
  function observe(element: HTMLElement | null) {
    if (!element) return;
    const doc = element.ownerDocument;
    let inView = false;
    const update = () => setVisible(inView && !doc.hidden);
    const Observer = doc.defaultView?.IntersectionObserver ?? IntersectionObserver;
    const observer = new Observer((entries) => {
      inView = entries.at(-1)?.isIntersecting === true;
      update();
    });
    observer.observe(element);
    doc.addEventListener("visibilitychange", update);
    return () => {
      observer.disconnect();
      doc.removeEventListener("visibilitychange", update);
    };
  }
  return { visible, observe };
}

export function RevisionPair({
  baseHeadSha,
  integratedSha,
}: {
  baseHeadSha: string;
  integratedSha: string | null;
}) {
  return (
    <span
      dir="ltr"
      className="inline-flex items-center gap-1.5 font-mono text-xs text-muted-foreground"
    >
      <SharedTooltipTrigger render={<span />} label={baseHeadSha}>
        {baseHeadSha.slice(0, 10)}
      </SharedTooltipTrigger>
      {integratedSha && (
        <>
          →
          <SharedTooltipTrigger render={<span className="text-foreground" />} label={integratedSha}>
            {integratedSha.slice(0, 10)}
          </SharedTooltipTrigger>
        </>
      )}
    </span>
  );
}
