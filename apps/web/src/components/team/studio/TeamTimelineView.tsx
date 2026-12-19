import { isTeamTerminal } from "./teamStudio";
import {
  TeamAttemptRecord,
  type TeamNodeState,
  type TeamTimelineEvent,
  TeamPublishOutcome,
  TeamRunStatus,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { formatDuration } from "@t3tools/shared/orchestrationTimingCopy";
import { useGT, useMessages } from "gt-react";
import {
  FlagIcon,
  MergeIcon,
  MessageSquarePlusIcon,
  PackageCheckIcon,
  RotateCcwIcon,
  TerminalIcon,
} from "lucide-react";
import { useNowSecond } from "../../../hooks/useNowSecond";
import { useClientSettings } from "../../../hooks/useSettings";
import { cn } from "../../../lib/utils";
import { formatShortTimestamp } from "../../../timestampFormat";
import { NodeStatus, nodeStatusLabel, RunStatus, PublishOutcome } from "./BuildStatus";
import { linkRing, nodeInteraction, type Studio } from "./teamStudio";
import { DiffTotals } from "./TeamWorkerActivity";

const colors = {
  succeeded: "border-success/60 bg-success/15 text-success-foreground",
  failed: "border-destructive/60 bg-destructive/15 text-destructive-foreground",
  blocked: "border-warning/60 bg-warning/15 text-warning-foreground",
  running: "border-info/60 bg-info/15 text-info-foreground",
  skipped: "border-input bg-muted",
  cancelled: "border-input bg-muted",
  pending: "border-input bg-muted",
} satisfies Record<TeamNodeState["status"], string>;
type Segment = Pick<
  TeamAttemptRecord,
  "attempt" | "nodeId" | "startedAt" | "reqVersion" | "diffStats"
> &
  Pick<TeamNodeState, "status" | "completedAt">;
// A brief attempt can be narrower than one pixel on a long-running trace.
// Reserve a readable target, using another row only where the targets collide.
function layoutAttempts(attempts: readonly Segment[], start: number, span: number, now: number) {
  const lanes: number[] = [];
  const entries = attempts.map((attempt) => {
    const begin = attempt.startedAt ?? attempt.completedAt;
    const left = begin ? Math.min(90, ((Date.parse(begin) - start) / span) * 100) : 0;
    const end = attempt.completedAt ? Date.parse(attempt.completedAt) : now;
    const right = Math.max(left + 10, ((end - start) / span) * 100);
    const available = lanes.findIndex((until) => until <= left);
    const lane = available === -1 ? lanes.length : available;
    lanes[lane] = right;
    return {
      attempt,
      style: {
        left: left + "%",
        width: right - left + "%",
        top: 0.625 + 2 * lane + "rem",
      },
    };
  });
  return { entries, height: 3 + Math.max(0, lanes.length - 1) * 2 + "rem" };
}
function milestoneIcon(kind: TeamTimelineEvent["kind"]) {
  if (kind.startsWith("merge")) return MergeIcon;
  if (kind.startsWith("gate")) return TerminalIcon;
  if (kind === "publish_outcome") return PackageCheckIcon;
  if (kind === "node_rework_triggered") return RotateCcwIcon;
  if (kind === "user_change_submitted" || kind === "spec_amended") return MessageSquarePlusIcon;
  return FlagIcon;
}
const isOutcome = Schema.is(TeamPublishOutcome);
const isRunStatus = Schema.is(TeamRunStatus);
const isAttemptStatus = Schema.is(TeamAttemptRecord.fields.status);

function Milestone({ event }: { event: TeamTimelineEvent }) {
  const gt = useGT();
  const { summary } = event;
  switch (event.kind) {
    case "publish_outcome":
      return isOutcome(summary) ? <PublishOutcome outcome={summary} /> : gt`Publish`;
    case "run_terminal":
      return isRunStatus(summary) ? <RunStatus status={summary} /> : summary;
    case "gate_finished":
      return isAttemptStatus(summary) ? <NodeStatus status={summary} /> : summary;
    case "gate_started":
      return gt`Verifying`;
    case "merge_started":
      return gt`Merging`;
    case "merge_completed":
      return gt`Merged`;
    case "merge_conflict":
      return gt`Merge conflict`;
    case "node_rework_triggered":
      return gt`Rework`;
    case "run_started": {
      const label = gt`Started`;
      return summary && summary !== label ? (
        <>
          {label} · {summary}
        </>
      ) : (
        label
      );
    }
    case "user_change_submitted":
      return (
        <>
          {gt`Update`} · {summary}
        </>
      );
    case "spec_amended":
      return (
        <>
          {gt`Requirements updated`} · {summary}
        </>
      );
  }
}

function LiveTrace({ studio }: { studio: Studio }) {
  const now = useNowSecond();
  return <Trace studio={studio} now={now} />;
}
export function TeamTimelineView({ studio }: { studio: Studio }) {
  const { run } = studio.controls;
  return isTeamTerminal(run.status) ||
    !Object.values(run.nodeStates).some((state) => state.status === "running") ? (
    <Trace studio={studio} now={Date.parse(run.completedAt ?? run.createdAt)} />
  ) : (
    <LiveTrace studio={studio} />
  );
}
function Trace({ studio, now }: { studio: Studio; now: number }) {
  const {
    controls: { run },
    nodes,
    records,
    ui,
  } = studio;
  const gt = useGT(),
    m = useMessages();
  const timestampFormat = useClientSettings((s) => s.timestampFormat);
  const events = records?.events ?? [];
  const markers = events.filter(
    (e) => e.kind === "user_change_submitted" || e.kind === "spec_amended",
  );
  const segments: Segment[] = [...(records?.attempts ?? [])];
  for (const [nodeId, state] of Object.entries(run.nodeStates)) {
    if (
      state.startedAt &&
      !segments.some((s) => s.nodeId === nodeId && s.attempt === state.attempt)
    )
      segments.push({ ...state, nodeId, reqVersion: state.basedOnReqVersion });
  }
  const times = [
    Date.parse(run.createdAt),
    ...(run.completedAt ? [Date.parse(run.completedAt)] : []),
    ...events.map((e) => Date.parse(e.at)),
    ...segments.flatMap((s) => [
      Date.parse(s.startedAt ?? s.completedAt ?? run.createdAt),
      s.completedAt ? Date.parse(s.completedAt) : now,
    ]),
  ];
  const start = Math.min(...times);
  const span = Math.max(1, Math.max(...times) - start);
  const percent = (at: number) => ((at - start) / span) * 100 + "%";
  const ids = Array.from(new Set([...nodes.map((n) => n.id), ...segments.map((s) => s.nodeId)]));
  return (
    <section className="space-y-3">
      <div className="overflow-x-auto rounded-xl border bg-card">
        <div className="min-w-[320px] text-2xs tabular-nums" dir="ltr">
          <div className="flex items-center border-b bg-muted/30 py-2">
            <span className="w-24 px-2 font-medium @[480px]:w-32">
              {gt`Attempts`} · {segments.length}
            </span>
            <div className="me-3 flex flex-1 justify-between text-muted-foreground">
              {[0, 1, 2, 3, 4].map((i) => (
                <span key={i}>{i === 0 ? "0" : formatDuration((span * i) / 4, m)}</span>
              ))}
            </div>
          </div>
          <div className="relative divide-y">
            {ids.map((id) => {
              const node = nodes.find((n) => n.id === id);
              const { entries, height } = layoutAttempts(
                segments.filter((s) => s.nodeId === id),
                start,
                span,
                now,
              );
              return (
                <div className="flex items-center" key={id} style={{ height }}>
                  <span className="sticky start-0 z-10 w-24 truncate bg-card px-2 font-medium @[480px]:w-32">
                    {node?.title ?? id}
                  </span>
                  <div className="relative me-3 h-full flex-1 border-s">
                    {entries.map(({ attempt, style }) => {
                      const label =
                        (node?.title ?? id) +
                        " · " +
                        gt`Attempt` +
                        " " +
                        attempt.attempt +
                        " · " +
                        nodeStatusLabel(attempt.status, m) +
                        " · V" +
                        attempt.reqVersion;
                      return (
                        <button
                          type="button"
                          key={attempt.attempt}
                          {...nodeInteraction(studio, id)}
                          data-attempt={attempt.attempt}
                          aria-label={label}
                          onClick={() => ui.select(id, attempt.attempt)}
                          aria-pressed={
                            ui.selectedNodeId === id &&
                            (ui.selectedAttempt ?? run.nodeStates[id]?.attempt) === attempt.attempt
                          }
                          className={cn(
                            "absolute flex h-7 cursor-pointer items-center justify-center gap-1 overflow-hidden rounded-md border font-medium hover:ring-1 hover:ring-inset aria-pressed:ring-2 aria-pressed:ring-inset aria-pressed:ring-info",
                            colors[attempt.status],
                            linkRing,
                          )}
                          style={style}
                        >
                          <span className="truncate">#{attempt.attempt}</span>
                          {attempt.diffStats && <DiffTotals {...attempt.diffStats} />}
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}
            <div className="pointer-events-none absolute inset-y-0 end-3 start-24 @[480px]:start-32">
              {markers.map((event) => (
                <span
                  key={event.seq}
                  className={cn(
                    "absolute inset-y-0 border-s border-dashed",
                    event.kind === "spec_amended" ? "border-info" : "border-warning",
                  )}
                  style={{ left: percent(Date.parse(event.at)) }}
                >
                  <span className="absolute top-0 rounded bg-card px-0.5 text-3xs">
                    {event.kind === "spec_amended" ? "V" + event.reqVersion : "+"}
                  </span>
                </span>
              ))}
            </div>
          </div>
        </div>
      </div>
      {records === null ? (
        <p className="text-warning-foreground">{gt`History unavailable`}</p>
      ) : !records ? (
        <p className="text-muted-foreground">{gt`Loading…`}</p>
      ) : null}
      {events.length > 0 && (
        <div className="space-y-1.5">
          <h4 className="font-medium">{gt`Milestones`}</h4>
          <div className="divide-y rounded-xl border bg-card">
            {events.map((event) => {
              const Icon = milestoneIcon(event.kind);
              const node = nodes.find((n) => n.id === event.nodeId);
              return (
                <div key={event.seq} className="flex items-start gap-2 p-2.5">
                  <Icon className="size-3.5 shrink-0 text-info-foreground" />
                  <time className="shrink-0 tabular-nums text-muted-foreground" dateTime={event.at}>
                    {formatShortTimestamp(event.at, timestampFormat)}
                  </time>
                  <span className="text-muted-foreground">V{event.reqVersion}</span>
                  <span className="wrap-anywhere">
                    {node && <strong>{node.title} · </strong>}
                    <Milestone event={event} />
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      )}
    </section>
  );
}
