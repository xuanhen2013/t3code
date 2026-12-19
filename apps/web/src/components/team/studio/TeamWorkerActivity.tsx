import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { buildThreadFeed } from "@t3tools/client-runtime/work-log/thread-feed";
import { workEntryHiddenByToolCallVisibility } from "@t3tools/client-runtime/work-log/presentation";
import {
  AuthTerminalReadScope,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type ThreadId,
} from "@t3tools/contracts";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";
import { useGT, useMessages } from "gt-react";
import { TerminalIcon } from "lucide-react";
import { useClientSettings } from "../../../hooks/useSettings";
import { useFormattingLocale } from "../../../i18n/I18nProvider";
import {
  useProject,
  useQuietThreadVisibleTurnItems,
  useThreadWorkspace,
} from "../../../state/entities";
import { useEnvironmentQuery } from "../../../state/query";
import { useEnvironmentScope } from "../../../state/session";
import { vcsEnvironment } from "../../../state/vcs";
import { CommandOutputPanel, useCommandOutputStreaming } from "../../chat/CommandOutputPanel";
import { ShellCommandBlock } from "../../chat/ShellCommandBlock";
import type { TeamControls } from "../teamControls";

type Worker = { environmentId: EnvironmentId; threadId: ThreadId };
export function LiveActivity({ environmentId, threadId }: Worker) {
  const gt = useGT();
  const resolve = useMessages();
  const locale = useFormattingLocale();
  const visibility = useClientSettings((settings) => settings.toolCallVisibility);
  const rows = useQuietThreadVisibleTurnItems(scopeThreadRef(environmentId, threadId));
  const items = rows.filter(
    (row): row is OrchestrationV2ProjectedTurnItem =>
      row.item.type !== "assistant_message" && row.item.type !== "reasoning",
  );
  const feed = buildThreadFeed(items, { resolve, ...(locale ? { locale } : {}) });
  const activities = feed.flatMap((entry) =>
    entry.type === "activity-group" ? entry.activities : [],
  );
  const activity = activities.findLast(
    (a) => a.toolLike && !workEntryHiddenByToolCallVisibility(a.workEntry, visibility),
  );
  return (
    <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
      <TerminalIcon className="size-3 shrink-0" />
      <span className="truncate">{activity?.summary ?? gt`Running`}</span>
    </span>
  );
}

export function LiveCommand({ environmentId, threadId }: Worker) {
  const read = useEnvironmentScope(environmentId, AuthTerminalReadScope);
  const streaming = useCommandOutputStreaming(environmentId);
  const rows = useQuietThreadVisibleTurnItems(
    read ? scopeThreadRef(environmentId, threadId) : null,
  );
  const item = rows.findLast(
    (row) => row.item.type === "command_execution" && row.item.status === "running",
  )?.item;
  if (item?.type !== "command_execution" || item.threadId !== threadId) return null;
  return (
    <ShellCommandBlock command={item.input}>
      {streaming ? (
        <CommandOutputPanel
          key={item.id}
          environmentId={environmentId}
          threadId={threadId}
          itemId={item.id}
          resizable="compact"
        />
      ) : (
        <CommandOutputPanel running output={normalizeTerminalOutput(item.output ?? "", 8192)} />
      )}
    </ShellCommandBlock>
  );
}

export function useWorkerCheckout({ run, environmentId }: TeamControls, child: ThreadId | null) {
  const workspace = useThreadWorkspace(child ? scopeThreadRef(environmentId, child) : null);
  const parent = useThreadWorkspace(scopeThreadRef(environmentId, run.parentThreadId));
  const project = useProject({ environmentId, projectId: run.projectId });
  const cwd = workspace?.worktreePath;
  if (
    !cwd ||
    child === run.parentThreadId ||
    workspace.projectId !== run.projectId ||
    cwd === project?.workspaceRoot ||
    cwd === parent?.worktreePath ||
    cwd === run.integration?.worktreePath
  )
    return null;
  return {
    cwd,
    single: !project?.trackedFolders?.length && (run.integration?.repositories?.length ?? 1) <= 1,
  };
}

export function DiffTotals({ additions, deletions }: { additions: number; deletions: number }) {
  return (
    <span
      dir="ltr"
      className="inline-flex shrink-0 gap-1 rounded border bg-background/75 px-1 font-mono text-2xs tabular-nums"
    >
      <span className="text-success-foreground">+{additions}</span>
      <span className="text-destructive-foreground">−{deletions}</span>
    </span>
  );
}
export function LiveDiff({ controls, threadId }: { controls: TeamControls; threadId: ThreadId }) {
  const checkout = useWorkerCheckout(controls, threadId);
  const { data } = useEnvironmentQuery(
    checkout?.single
      ? vcsEnvironment.status({
          environmentId: controls.environmentId,
          input: { cwd: checkout.cwd, includeRemote: false },
        })
      : null,
  );
  return data?.isRepo ? (
    <DiffTotals additions={data.workingTree.insertions} deletions={data.workingTree.deletions} />
  ) : null;
}
