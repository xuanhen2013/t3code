import type { SideThreadOpenIntent } from "@t3tools/client-runtime/side-thread";
import { formatSubagentDisplayTitle } from "@t3tools/client-runtime/state/subagent-display";
import { promptTitle } from "@t3tools/client-runtime/state/subagentRuntime";
import {
  deriveSubagentBoardGroups,
  type ThreadSubagentOverviewRow,
} from "@t3tools/client-runtime/state/thread-subagents";
import { type ThreadId } from "@t3tools/contracts/baseSchemas";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import {
  isOrchestrationV2WorkActive,
  orchestrationV2SubagentDisplayStatus,
  type OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { useGT, useMessages } from "gt-react";
import {
  ArrowLeftRightIcon,
  CheckIcon,
  ChevronDownIcon,
  FileDiffIcon,
  GitBranchIcon,
  Maximize2Icon,
  MessagesSquareIcon,
  NotebookPenIcon,
  ReplyIcon,
  SquareIcon,
  XIcon,
  type LucideIcon,
} from "lucide-react";
import { useEffect, useState } from "react";
import { cn } from "~/lib/utils";
import { useRightPanelStore } from "~/rightPanelStore";
import { useLinkedThreadOpener } from "~/state/linkedThreadView";
import ChatMarkdown from "../ChatMarkdown";
import { Button } from "../ui/button";
import { Checkbox } from "../ui/checkbox";
import { MiddleTruncate } from "../ui/middle-truncate";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { AgentElapsed } from "./AgentElapsed";
import { threadRelationshipStatusLabel } from "./ThreadRelationshipIcon";
import { EnvironmentSubagentAvatar } from "./V2LifecycleRow";
import { toSubagentElapsedInput } from "./threadSubagentsPanel.logic";

type Agent = OrchestrationV2Subagent;
type Row = ThreadSubagentOverviewRow;
interface BoardProps {
  threadRef: ScopedThreadRef;
  agents: readonly Agent[];
  rows: readonly Row[];
  canOperate: boolean;
  onOpen: (id: ThreadId, intent: SideThreadOpenIntent) => void;
  onStop: (row: Row) => void;
  onDiff: (id: ThreadId) => void;
  onAppend: ((agent: Agent, text: string) => Promise<boolean>) | null;
  loadDetail: (agent: Agent) => Promise<string | null>;
  stopping?: boolean;
  cwd?: string | undefined;
}

function Action({
  label,
  icon: Icon,
  onClick,
  disabled = false,
}: {
  label: string;
  icon: LucideIcon;
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <div className="min-w-0">
      <div className="@[480px]/card:hidden">
        <SharedTooltipTrigger
          label={label}
          render={
            <Button
              size="icon-xs"
              variant="ghost-muted"
              aria-label={label}
              disabled={disabled}
              onClick={onClick}
            >
              <Icon />
            </Button>
          }
        />
      </div>
      <div className="hidden min-w-0 @[480px]/card:flex">
        <Button
          className="max-w-full"
          size="xs"
          variant="ghost-muted"
          aria-label={label}
          disabled={disabled}
          onClick={onClick}
        >
          <Icon />
          <span className="max-w-32 truncate">{label}</span>
        </Button>
      </div>
    </div>
  );
}

function agentLabel(agent: Agent) {
  return agent.presetAlias
    ? `@${agent.presetAlias}`
    : (agent.executedModel ?? agent.model ?? agent.modelSelection?.model ?? agent.driver)
        .split("/")
        .at(-1);
}

function plainSummary(raw: string) {
  return raw
    .replace(/\[([^\]]+)\]\([^)\s]*(?:\)|$)/g, "$1")
    .replace(/^\s{0,3}#{1,6}\s+/gm, "")
    .replace(/[*`~]+/g, "")
    .trim();
}

function AgentCard({
  agent,
  row,
  board,
}: {
  agent: Agent;
  row: Row | undefined;
  board: BoardProps;
}) {
  const gt = useGT();
  const m = useMessages();
  const [expanded, setExpanded] = useState(false);
  const [detail, setDetail] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [added, setAdded] = useState(false);
  const [failed, setFailed] = useState(false);
  const child = agent.childThreadId;
  const shell = row?.childShell;
  const current = row?.rawSubagent?.id === agent.id || row?.subagent?.id === agent.id;
  const displayed = current ? (row.subagent ?? agent) : agent;
  const status = orchestrationV2SubagentDisplayStatus({
    status: current ? row.status : agent.status,
    parked: displayed.parked,
  });
  const running = status === "running" || status === "pending";
  const settled = status === "completed" || status === "waiting" || status === "idle";
  const title = formatSubagentDisplayTitle(
    agent.title?.trim() || shell?.title || promptTitle(agent.prompt) || gt`Subagent`,
  );
  const opener = useLinkedThreadOpener(board.threadRef, agent.remoteChild, title);
  const open = child
    ? () => board.onOpen(child, "primary")
    : opener
      ? () => opener.open("primary")
      : null;
  const branch =
    agent.isolation === "worktree" ||
    (agent.isolation === undefined && shell?.worktreePath && shell.worktreePath !== board.cwd)
      ? shell?.branch
      : null;
  const body =
    (running ? displayed.progress?.trim() : agent.result?.trim() || agent.progress?.trim()) || "";
  const available = !!body || !!agent.resultOmitted;
  const toggle = async () => {
    if (expanded || detail !== null) {
      setExpanded(!expanded);
      return;
    }
    setBusy(true);
    const full = await board.loadDetail(agent);
    setBusy(false);
    setDetail(full);
    setFailed(!full);
    setExpanded(!!full);
  };
  const append = async () => {
    if (!board.onAppend || busy || added) return;
    setBusy(true);
    const text = detail ?? (agent.resultOmitted ? await board.loadDetail(agent) : body);
    if (text && agent.resultOmitted) setDetail(text);
    const ok = !!text && (await board.onAppend(agent, text));
    setAdded(ok);
    setFailed(!text);
    setBusy(false);
  };
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- return the acknowledgement to its action label after 1.5 seconds
  useEffect(() => {
    if (!added) return;
    const timer = setTimeout(() => setAdded(false), 1500);
    return () => clearTimeout(timer);
  }, [added]);
  return (
    <article
      data-subagent-panel-row={child ?? agent.id}
      className="@container/card flex h-full min-w-0 flex-col rounded-lg border border-border/60 bg-background px-3 py-2.5"
    >
      <div className="flex min-w-0 items-center gap-2">
        <EnvironmentSubagentAvatar
          environmentId={board.threadRef.environmentId}
          providerInstanceId={agent.providerInstanceId}
          driver={agent.driver}
          remote={agent.remoteChild}
          status={status}
        />
        <div className="min-w-0 flex-1">
          <div className="flex min-w-0 items-center gap-1.5">
            {open ? (
              <button
                type="button"
                className="min-w-0 flex-1 cursor-pointer truncate text-start text-sm font-medium hover:underline"
                onClick={open}
              >
                {title}
              </button>
            ) : (
              <span className="min-w-0 flex-1 truncate text-sm font-medium">{title}</span>
            )}
            <span
              className={cn(
                "max-w-[38%] truncate text-2xs",
                running ? "text-info" : "text-muted-foreground",
              )}
            >
              {threadRelationshipStatusLabel(status, m)}
            </span>
          </div>
          <div className="flex min-w-0 items-center gap-2 text-2xs text-muted-foreground">
            <span className="min-w-0 flex-1 truncate">{agentLabel(agent)}</span>
            <span className="shrink-0 font-mono tabular-nums">
              <AgentElapsed compact agent={toSubagentElapsedInput(current ? row : agent)} />
            </span>
          </div>
        </div>
      </div>
      {branch && child ? (
        <div className="mt-2 flex min-w-0 items-center gap-1 text-xs text-muted-foreground">
          <span className="inline-flex min-w-0 items-center gap-1 rounded-full bg-muted px-2 py-0.5 font-mono">
            <GitBranchIcon className="size-3 shrink-0" />
            <MiddleTruncate value={branch} />
          </span>
          <Button variant="ghost" size="micro" onClick={() => board.onDiff(child)}>
            <FileDiffIcon />
            {gt({ context: "worktree changes" })`Diff`}
          </Button>
        </div>
      ) : null}
      {expanded && detail ? (
        <div className="mt-2 min-w-0 text-sm wrap-anywhere">
          <ChatMarkdown
            text={detail}
            threadRef={board.threadRef}
            cwd={shell?.worktreePath ?? board.cwd}
          />
        </div>
      ) : body ? (
        <p
          className={cn(
            "mt-2 text-xs leading-relaxed whitespace-pre-wrap wrap-anywhere",
            running ? "truncate text-muted-foreground" : "line-clamp-4",
          )}
        >
          {plainSummary(body)}
        </p>
      ) : null}
      {!running && available ? (
        <div className="mt-1">
          <Button
            variant="ghost-muted"
            size="micro"
            disabled={busy}
            aria-expanded={expanded}
            onClick={toggle}
          >
            <ChevronDownIcon className={cn(expanded && "rotate-180")} />
            {expanded ? gt({ context: "agent result" })`Collapse` : gt`Expand full text`}
          </Button>
        </div>
      ) : null}
      {failed ? (
        <p
          role="alert"
          className="text-xs text-destructive"
        >{gt`Could not load the full result.`}</p>
      ) : null}
      <div className="mt-auto flex min-w-0 flex-nowrap items-center gap-1 pt-1">
        {open ? (
          <Action label={gt`View conversation`} icon={MessagesSquareIcon} onClick={open} />
        ) : null}
        {board.canOperate && running && current && row.stopTarget ? (
          <Action
            label={gt({ context: "stop a running subagent" })`Stop`}
            icon={SquareIcon}
            disabled={board.stopping === true}
            onClick={() => board.onStop(row)}
          />
        ) : null}
        {board.canOperate && settled && child && agent.origin === "app_owned" ? (
          <Action
            label={gt({ context: "send a follow-up message" })`Follow up`}
            icon={ReplyIcon}
            onClick={() => board.onOpen(child, "panel")}
          />
        ) : null}
        {board.canOperate && settled && available && board.onAppend ? (
          <Action
            label={added ? gt({ context: "saved to shared notes" })`Added` : gt`Add to notes`}
            icon={added ? CheckIcon : NotebookPenIcon}
            disabled={busy || added}
            onClick={append}
          />
        ) : null}
      </div>
    </article>
  );
}

function Compare({
  agents,
  board,
  rows,
  close,
}: {
  agents: readonly Agent[];
  board: BoardProps;
  rows: ReadonlyMap<string, Row>;
  close: () => void;
}) {
  const gt = useGT();
  const [active, setActive] = useState(0);
  const [pair, setPair] = useState(() => agents.slice(0, 2).map((agent) => agent.id));
  const index = active % agents.length;
  const select = (next: number) => setActive((next + agents.length) % agents.length);
  return (
    <div className="min-w-0">
      <div className="sticky top-0 z-10 mb-2 flex min-w-0 items-center gap-1 bg-background py-1.5">
        <div className="flex min-w-0 flex-1 items-center gap-1 @[640px]/board:hidden">
          <div
            className="flex min-w-0 flex-1 overflow-x-auto rounded-lg bg-muted p-0.5"
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              event.stopPropagation();
              const next = index + (event.key === "ArrowLeft" ? -1 : 1);
              select(next);
              const tabs = event.currentTarget.querySelectorAll("button");
              tabs[(next + agents.length) % agents.length]?.focus();
            }}
          >
            {agents.map((agent, i) => (
              <button
                key={agent.id}
                type="button"
                autoFocus={i === 0}
                aria-pressed={i === index}
                onClick={() => select(i)}
                className="min-w-14 flex-1 cursor-pointer truncate rounded-md px-2 py-1 text-xs text-muted-foreground aria-pressed:bg-background aria-pressed:text-foreground"
              >
                {agentLabel(agent)}
              </button>
            ))}
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => useRightPanelStore.getState().setMaximized(board.threadRef, true)}
          >
            <Maximize2Icon />
            {gt`Show side by side`}
          </Button>
        </div>
        <div className="hidden min-w-0 flex-1 flex-wrap items-center gap-3 @[640px]/board:flex">
          {agents.length > 2 ? (
            agents.map((agent) => (
              <label key={agent.id} className="flex min-w-0 items-center gap-1.5 text-xs">
                <Checkbox
                  checked={pair.includes(agent.id)}
                  onCheckedChange={(checked) =>
                    setPair(
                      checked
                        ? [...pair.slice(-1), agent.id]
                        : pair.filter((id) => id !== agent.id),
                    )
                  }
                />
                <span className="truncate">{agentLabel(agent)}</span>
              </label>
            ))
          ) : (
            <span className="text-xs font-medium">{gt({
              context: "subagent results",
            })`Compare`}</span>
          )}
        </div>
        <Button size="icon-xs" variant="ghost" aria-label={gt`Close comparison`} onClick={close}>
          <XIcon />
        </Button>
      </div>
      <div className="grid min-w-0 gap-2 @[640px]/board:grid-cols-2">
        {agents.map((agent, i) => (
          <div
            key={agent.id}
            className={cn(
              "min-w-0",
              index !== i && "hidden",
              pair.includes(agent.id) ? "@[640px]/board:block" : "@[640px]/board:hidden",
            )}
          >
            <AgentCard agent={agent} row={rows.get(agent.id)} board={board} />
          </div>
        ))}
      </div>
    </div>
  );
}

function Round({
  board,
  agents,
  rows,
  round,
  latest,
  compare,
}: {
  board: BoardProps;
  agents: readonly Agent[];
  rows: ReadonlyMap<string, Row>;
  round: number;
  latest: boolean;
  compare: () => void;
}) {
  const gt = useGT();
  const [expanded, setExpanded] = useState<boolean | null>(null);
  const parallel = agents.length > 1;
  const finished = agents.filter((agent) => !isOrchestrationV2WorkActive(agent.status)).length;
  const open = expanded ?? (latest || finished < agents.length);
  const count = agents.length;
  return (
    <section
      className={cn(
        "min-w-0",
        parallel
          ? "rounded-xl border border-border/60 bg-muted/35 p-2"
          : "ms-2 border-s border-border ps-3",
      )}
    >
      {parallel || !latest ? (
        <div className="flex min-w-0 items-center gap-1">
          <button
            type="button"
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-1 text-start text-xs text-muted-foreground"
            aria-expanded={open}
            onClick={() => setExpanded(!open)}
          >
            <ChevronDownIcon className={cn("size-3 shrink-0", !open && "-rotate-90")} />
            <span className="min-w-0 flex-1 truncate">
              {parallel
                ? gt`Round ${{ round }} · Parallel (${{ count }})`
                : agents[0]?.title || agentLabel(agents[0]!)}
            </span>
            {parallel ? (
              <span className="shrink-0 tabular-nums">
                {finished}/{count}
              </span>
            ) : null}
          </button>
          {parallel ? (
            <Button size="xs" variant="ghost" onClick={compare}>
              <ArrowLeftRightIcon />
              {gt({ context: "subagent results" })`Compare`}
            </Button>
          ) : null}
        </div>
      ) : null}
      {open ? (
        <div className={cn("grid min-w-0 gap-2", (parallel || !latest) && "mt-2")}>
          {agents.map((agent) => (
            <AgentCard key={agent.id} agent={agent} row={rows.get(agent.id)} board={board} />
          ))}
        </div>
      ) : null}
    </section>
  );
}

export function SubagentBoard(board: BoardProps) {
  const gt = useGT();
  const [history, setHistory] = useState(false);
  const [compare, setCompare] = useState<string | null>(null);
  const current = deriveSubagentBoardGroups({
    environmentId: board.threadRef.environmentId,
    subagents: board.agents,
    view: "current",
  });
  const hasHistory =
    current.reduce((sum, group) => sum + group.subagents.length, 0) < board.agents.length;
  const groups =
    history && hasHistory
      ? deriveSubagentBoardGroups({
          environmentId: board.threadRef.environmentId,
          subagents: board.agents,
          view: "history",
        })
      : current;
  const rows = new Map<string, Row>();
  const children = new Map<ThreadId, Row>();
  for (const row of board.rows) {
    const agent = row.rawSubagent ?? row.subagent;
    if (agent) rows.set(agent.id, row);
    if (row.childThreadId) children.set(row.childThreadId, row);
  }
  for (const agent of board.agents) {
    const row = agent.childThreadId ? children.get(agent.childThreadId) : undefined;
    if (row && !rows.has(agent.id)) rows.set(agent.id, row);
  }
  const selected = groups.find((group) => group.parallel && group.subagents[0]?.id === compare);
  return (
    <div className="@container/board min-w-0">
      {selected ? (
        <Compare
          key={compare}
          agents={selected.subagents}
          rows={rows}
          board={board}
          close={() => setCompare(null)}
        />
      ) : (
        <>
          {hasHistory ? (
            <div className="flex items-center gap-1 px-2 pb-2">
              <Button
                variant={history ? "ghost-muted" : "secondary"}
                size="xs"
                aria-pressed={!history}
                onClick={() => setHistory(false)}
              >{gt({ context: "latest subagent tasks" })`Current`}</Button>
              <Button
                variant={history ? "secondary" : "ghost-muted"}
                size="xs"
                aria-pressed={history}
                onClick={() => setHistory(true)}
              >{gt({ context: "past subagent tasks" })`Run history`}</Button>
            </div>
          ) : null}
          <div className="grid min-w-0 gap-2 p-2">
            {groups.map((group, i) => (
              <Round
                key={group.subagents[0]!.id}
                board={board}
                agents={group.subagents}
                rows={rows}
                round={i + 1}
                latest={i === groups.length - 1}
                compare={() => setCompare(group.subagents[0]!.id)}
              />
            ))}
          </div>
        </>
      )}
    </div>
  );
}
