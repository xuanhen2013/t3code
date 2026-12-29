import {
  type TaskLoopChoice,
  type taskLoopReview,
  taskLoopReviewResponse,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { TaskLoopReviewFinding } from "@t3tools/contracts/taskLoop";
import { msg, useGT, useMessages } from "gt-react";
import { FileDiffIcon, RotateCcwIcon } from "lucide-react";
import { useState } from "react";
import type { DiffInspection } from "~/diffPanelStore";
import { cn } from "~/lib/utils";
import { textDirection } from "~/textDirection";
import { Badge } from "../ui/badge";
import { Button, InlineButton } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Textarea } from "../ui/textarea";
import type { TaskPlan } from "./TaskLoopPlanState";

const dispositions = {
  fix: msg("Fix"),
  ignore: msg("Ignore"),
  false_positive: msg("False positive"),
  choose_a: msg("Option A"),
  choose_b: msg("Option B"),
  resolved: msg("Resolved"),
  open: msg("Open finding"),
};

const severity = { high: msg("High"), medium: msg("Medium"), low: msg("Low") };
const groups = {
  decision: msg("Design choice · Your decision"),
  defect: msg("Defects"),
  drift: msg("Deviations from the plan"),
};

export function ReviewPath({ plan, target }: { plan: TaskPlan; target: DiffInspection }) {
  const { path, line, endLine } = target;
  return (
    <span className="inline-flex min-w-0 max-w-full items-center gap-1 font-mono text-2xs text-muted-foreground [--inline-button-text-align:left] [--inline-button-white-space:normal]">
      <FileDiffIcon className="size-3 shrink-0" />
      <InlineButton
        tone="muted"
        className="min-w-0 max-w-full shrink"
        onClick={() => plan.onInspectDiff(target)}
      >
        <span dir="ltr" className="min-w-0 wrap-anywhere">
          {path}
          {line && `:${line}`}
          {endLine && endLine !== line && `–${endLine}`}
        </span>
      </InlineButton>
    </span>
  );
}

function Finding({
  plan,
  finding,
  choice,
  onChange,
  history,
}: {
  plan: TaskPlan;
  finding: TaskLoopReviewFinding;
  choice?: TaskLoopChoice | undefined;
  onChange?: ((value: TaskLoopChoice) => void) | undefined;
  history?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { kind, title, path, side, line, endLine } = finding;
  const decision = kind === "decision";
  const selected = choice?.disposition ?? (decision ? "" : "fix");
  const note = choice?.note ?? "";
  return (
    <article className="min-w-0 space-y-1 py-1.5">
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5">
        {history && (
          <span className="text-2xs text-muted-foreground">
            {gt`Round ${{ round: finding.round }}`} · {m(dispositions[finding.disposition])}
          </span>
        )}
        {!decision && (
          <Badge
            size="sm"
            variant={
              finding.severity === "high"
                ? "error"
                : finding.severity === "medium"
                  ? "warning"
                  : "secondary"
            }
          >
            {m(severity[finding.severity])}
          </Badge>
        )}
        <h5 className="min-w-0 font-medium" dir={textDirection(title)}>
          {title}
        </h5>
        <ReviewPath plan={plan} target={{ path, side, line, ...(endLine ? { endLine } : {}) }} />
      </div>
      <p className="text-muted-foreground" dir={textDirection(finding.reason)}>
        {finding.reason} <span dir={textDirection(finding.impact)}>{finding.impact}</span>
      </p>
      {kind === "drift" && finding.taskAnchor && (
        <span className="inline-block max-w-full rounded bg-muted px-1.5 py-0.5 text-2xs">
          {finding.taskAnchor}
        </span>
      )}
      {history && finding.dispositionNote && <p>{finding.dispositionNote}</p>}
      {decision && onChange && (
        <RadioGroup
          className="min-w-0 flex-row flex-wrap"
          aria-label={title}
          disabled={plan.busy}
          value={selected}
          onValueChange={(value) => {
            if (value === "choose_a" || value === "choose_b") onChange({ disposition: value });
          }}
        >
          {(["choose_a", "choose_b"] as const).map((value) => (
            <label
              key={value}
              className={cn(
                "flex min-w-0 flex-1 basis-44 cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1.5",
                selected === value
                  ? "border-task-loop/50 bg-task-loop/5"
                  : "border-border hover:border-task-loop/40",
              )}
            >
              <Radio value={value} />
              <span className="shrink-0 font-medium">{m(dispositions[value])}</span>
              <span>{value === "choose_a" ? finding.optionA : finding.optionB}</span>
            </label>
          ))}
        </RadioGroup>
      )}
      {!decision && onChange && (
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          <div role="group" aria-label={title} className="flex flex-wrap gap-0.5">
            {(["fix", "ignore", "false_positive"] as const).map((disposition) => (
              <Button
                key={disposition}
                size="compact"
                variant={selected === disposition ? "secondary" : "ghost-muted"}
                aria-pressed={selected === disposition}
                disabled={plan.busy}
                onClick={() => onChange({ disposition, note })}
              >
                {m(dispositions[disposition])}
              </Button>
            ))}
          </div>
          {(selected === "ignore" || selected === "false_positive") && (
            <div className="min-w-0 flex-1 basis-44">
              <Textarea
                size="compact"
                rows={1}
                aria-label={gt`Reason for the decision`}
                placeholder={gt`Add a reason to continue`}
                required
                aria-invalid={!note.trim()}
                disabled={plan.busy}
                maxLength={2048}
                value={note}
                onChange={(event) =>
                  onChange({ disposition: selected, note: event.currentTarget.value })
                }
              />
              {!note.trim() && (
                <p className="text-2xs text-destructive-foreground">{gt`A reason is required.`}</p>
              )}
            </div>
          )}
        </div>
      )}
    </article>
  );
}

export function FindingHistory({
  plan,
  findings,
}: {
  plan: TaskPlan;
  findings: readonly TaskLoopReviewFinding[];
}) {
  return findings.map((finding) => (
    <Finding key={finding.id} plan={plan} finding={finding} history />
  ));
}

export function TaskLoopFindings({
  plan,
  review,
}: {
  plan: TaskPlan;
  review: ReturnType<typeof taskLoopReview>;
}) {
  const gt = useGT();
  const m = useMessages();
  const { run, busy, act } = plan;
  const { blockers, low, checksPassed } = review;
  const code = run.statusReason.code;
  const interactive =
    run.phase === "awaiting_decision" &&
    ["manual_review", "review_decision", "circuit_breaker"].includes(code);
  const circuit = interactive && code === "circuit_breaker";
  const [choices, setChoices] = useState<ReadonlyMap<string, TaskLoopChoice>>(new Map());
  const [guidance, setGuidance] = useState("");
  const hasDecision = blockers.some((finding) => finding.kind === "decision");
  const fix = interactive && taskLoopReviewResponse(run, "fix_selected", choices, guidance);
  const canOfferDelivery = interactive && checksPassed && !hasDecision;
  const deliver = canOfferDelivery && taskLoopReviewResponse(run, "proceed_delivery", choices);
  const stop = circuit && taskLoopReviewResponse(run, "stop_here", choices);
  return (
    <>
      {(["decision", "defect", "drift"] as const).map((kind) => {
        const items = blockers.filter((finding) => finding.kind === kind);
        if (!items.length) return null;
        return (
          <section key={kind} className="min-w-0 border-t border-border/60 pt-2">
            <h4 className={cn("font-medium", kind === "decision" && "text-task-loop-foreground")}>
              {m(groups[kind])}
            </h4>
            <div className="divide-y divide-border/50">
              {items.map((finding) => (
                <Finding
                  key={finding.id}
                  plan={plan}
                  finding={finding}
                  choice={choices.get(finding.id)}
                  onChange={
                    interactive
                      ? (choice) =>
                          setChoices((previous) => new Map(previous).set(finding.id, choice))
                      : undefined
                  }
                />
              ))}
            </div>
          </section>
        );
      })}
      {low.length > 0 && (
        <details>
          <summary className="cursor-pointer text-muted-foreground hover:text-foreground">
            {gt`Low-priority suggestions (${{ count: low.length }}) · No fixes required for delivery`}
          </summary>
          {low.map((finding) => (
            <Finding key={finding.id} plan={plan} finding={finding} />
          ))}
        </details>
      )}
      {circuit && (
        <Textarea
          size="compact"
          rows={2}
          maxLength={2048}
          disabled={busy}
          required
          aria-label={gt`Guidance for the next round`}
          placeholder={gt`Tell the developer what to change next…`}
          value={guidance}
          onChange={(event) => setGuidance(event.currentTarget.value)}
        />
      )}
      {interactive && (
        <footer className="flex min-w-0 flex-wrap items-center gap-1.5">
          <Button
            size="xs-multiline"
            className="max-w-full"
            disabled={busy || !fix}
            onClick={() => fix && void act(fix)}
          >
            <RotateCcwIcon />
            {circuit ? gt`Guide one more round` : gt`Fix selected issues`}
          </Button>
          {stop && (
            <Button
              size="xs-multiline"
              className="max-w-full"
              variant="outline"
              disabled={busy}
              onClick={() => void act(stop)}
            >
              {gt`Stop here, I’ll fix it myself`}
            </Button>
          )}
          {canOfferDelivery && (!circuit || deliver) && (
            <Button
              size="xs-multiline"
              className="max-w-full"
              variant={circuit ? "ghost-muted" : "outline"}
              disabled={busy || !deliver}
              onClick={() => deliver && void act(deliver)}
            >
              {circuit ? gt`Ignore remaining issues and deliver` : gt`Continue to delivery`}
            </Button>
          )}
        </footer>
      )}
    </>
  );
}
