import {
  type taskLoopReview,
  taskLoopReviewResponse,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import type { TaskLoopReviewFinding } from "@t3tools/contracts/taskLoop";
import { msg, useGT, useMessages } from "gt-react";
import type { DiffInspection } from "~/diffPanelStore";
import { textDirection } from "~/textDirection";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button, InlineButton } from "../ui/button";
import { Radio, RadioGroup } from "../ui/radio-group";
import type { TaskPlan } from "./TaskLoopPlanState";
import { Consensus } from "./ReviewPanel";

const dispositions = {
  fix: msg("Fix"),
  ignore: msg("Ignore"),
  false_positive: msg("False positive"),
  choose_a: msg("Option A"),
  choose_b: msg("Option B"),
  resolved: msg("Resolved"),
  open: msg("Open finding"),
};

export function ReviewPath({ plan, target }: { plan: TaskPlan; target: DiffInspection }) {
  const { path, line, endLine } = target;
  return (
    <span className="inline-flex min-w-0 max-w-full font-mono text-2xs text-muted-foreground [--inline-button-text-align:left] [--inline-button-white-space:normal]">
      <InlineButton
        tone="muted"
        className="min-w-0 max-w-full shrink"
        onClick={() => plan.onInspectDiff(target)}
      >
        <span
          dir="ltr"
          className="min-w-0 wrap-anywhere underline decoration-muted-foreground/40 underline-offset-2"
        >
          {path}
          {line && `:${line}`}
          {endLine && endLine !== line && `–${endLine}`}
        </span>
      </InlineButton>
    </span>
  );
}

export function Finding({
  plan,
  finding,
  history = false,
  interactive = false,
}: {
  plan: TaskPlan;
  finding: TaskLoopReviewFinding;
  history?: boolean;
  interactive?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  const { id, kind, title, path, side, line, endLine, reason, impact } = finding;
  return (
    <article className="min-w-0 space-y-0.5">
      <div className="flex min-w-0 flex-wrap items-baseline gap-x-2">
        {history && (
          <span className="inline-flex flex-wrap items-baseline gap-x-2.5 text-2xs text-muted-foreground">
            <span className="tabular-nums">{gt`Round ${{ round: finding.round }}`}</span>
            <span className="font-medium">{m(dispositions[finding.disposition])}</span>
          </span>
        )}
        <h4 className="font-medium" dir={textDirection(title)}>
          {title}
        </h4>
        <Consensus count={finding.reviewers?.length} />
        <ReviewPath plan={plan} target={{ path, side, line, ...(endLine ? { endLine } : {}) }} />
      </div>
      <SharedTooltipTrigger
        label={`${reason} ${impact}`}
        render={<p className="line-clamp-2 text-muted-foreground" dir={textDirection(reason)} />}
      >
        {reason} <bdi>{impact}</bdi>
      </SharedTooltipTrigger>
      {history && finding.dispositionNote && <p>{finding.dispositionNote}</p>}
      {interactive && kind === "decision" && (
        <RadioGroup
          className="min-w-0 flex-row flex-wrap"
          aria-label={title}
          disabled={plan.busy}
          value={plan.choices.get(id) ?? ""}
          onValueChange={(value) => {
            if (value === "choose_a" || value === "choose_b") plan.choose(id, value);
          }}
        >
          {(["choose_a", "choose_b"] as const).map((value) => (
            <label
              key={value}
              className="flex min-w-0 cursor-pointer items-center gap-1.5 py-1 pe-2"
            >
              <Radio value={value} />
              <span className="shrink-0 font-medium">{m(dispositions[value])}</span>
              <span>{value === "choose_a" ? finding.optionA : finding.optionB}</span>
            </label>
          ))}
        </RadioGroup>
      )}
    </article>
  );
}

export function TaskLoopFindings({
  plan,
  review,
}: {
  plan: TaskPlan;
  review: ReturnType<typeof taskLoopReview>;
}) {
  const gt = useGT();
  const { run, busy, act, choices } = plan;
  const { blockers, checks } = review;
  const circuit = run.statusReason.code === "circuit_breaker";
  const failed = checks.filter((check) => !check.passed);
  const decisions = blockers.filter((item) => item.kind === "decision");
  const hasDecision = decisions.length > 0;
  const primary = hasDecision ? decisions : blockers.length ? blockers : review.low;
  const additional = hasDecision ? blockers.filter((item) => item.kind !== "decision") : [];
  const single = blockers.length === 1 ? decisions[0] : null;
  const fixLabel = hasDecision ? gt`Fix using my choices` : gt`Apply suggested fixes`;
  const fix = taskLoopReviewResponse(
    run,
    "fix_selected",
    choices,
    circuit && hasDecision ? fixLabel : "",
  );
  const deliver = taskLoopReviewResponse(
    run,
    "proceed_delivery",
    choices,
    gt`I chose to ignore this issue and proceed with delivery.`,
  );
  const stop = taskLoopReviewResponse(run, "stop_here", choices);
  return (
    <>
      {circuit && failed.length > 0 && (
        <ul className="text-muted-foreground">
          {failed.map((check) => (
            <li key={check.id}>
              <code>{check.name}</code>
            </li>
          ))}
        </ul>
      )}
      {primary.length > 0 && (
        <ol className="list-decimal space-y-2 ps-5 marker:text-muted-foreground">
          {primary.map((finding) => (
            <li key={finding.id}>
              <Finding plan={plan} finding={finding} interactive />
            </li>
          ))}
        </ol>
      )}
      {additional.length > 0 && (
        <div className="space-y-1.5 border-t border-border/50 pt-2">
          <p className="text-muted-foreground">{gt`Also fixed in the next round:`}</p>
          <ul className="list-disc space-y-2 ps-5 marker:text-muted-foreground">
            {additional.map((finding) => (
              <li key={finding.id}>
                <Finding plan={plan} finding={finding} />
              </li>
            ))}
          </ul>
        </div>
      )}
      <footer className="flex min-w-0 flex-wrap items-center gap-1.5">
        {single
          ? (["choose_a", "choose_b"] as const).map((choice) => {
              const label =
                choice === "choose_a" ? gt`Continue with option A` : gt`Continue with option B`;
              const response = taskLoopReviewResponse(
                run,
                "fix_selected",
                new Map([[single.id, choice]]),
                circuit ? label : "",
              );
              return (
                <Button
                  key={choice}
                  size="xs-multiline"
                  variant="secondary"
                  disabled={busy || !response}
                  onClick={() => response && void act(response)}
                >
                  {label}
                </Button>
              );
            })
          : (hasDecision || (!circuit && blockers.length > 0)) && (
              <Button
                size="xs-multiline"
                disabled={busy || !fix}
                onClick={() => fix && void act(fix)}
              >
                {fixLabel}
              </Button>
            )}
        {!circuit && deliver && (
          <Button
            size="xs-multiline"
            variant="secondary"
            disabled={busy}
            onClick={() => void act(deliver)}
          >
            {gt`Ignore and deliver`}
          </Button>
        )}
        {stop && (
          <Button
            size="xs-multiline"
            variant={circuit && !hasDecision ? "secondary" : "ghost-muted"}
            disabled={busy}
            onClick={() => void act(stop)}
          >
            {gt`Stop here, I’ll fix it myself`}
          </Button>
        )}
        {circuit && deliver && (
          <Button
            size="xs-multiline"
            variant="ghost-muted"
            disabled={busy}
            onClick={() => void act(deliver)}
          >
            {gt`Ignore remaining issues and deliver`}
          </Button>
        )}
      </footer>
      {circuit && (
        <p className="text-muted-foreground">{gt`Or send guidance in the composer below for one more round of fixes.`}</p>
      )}
    </>
  );
}
