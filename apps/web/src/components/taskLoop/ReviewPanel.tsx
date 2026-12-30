import { taskLoopReviewers } from "@t3tools/client-runtime/state/taskLoopPresentation";
import { useGT } from "gt-react";
import { ChevronRightIcon } from "lucide-react";
import { ReviewerRows } from "./TaskLoopDevelopment";
import type { TaskPlan } from "./TaskLoopPlanState";

export function ReviewDetailsSummary() {
  const gt = useGT();
  return (
    <summary className="flex cursor-pointer list-none items-center gap-2 text-muted-foreground hover:text-foreground [&::-webkit-details-marker]:hidden">
      <ChevronRightIcon
        aria-hidden="true"
        className="size-3.5 shrink-0 group-open/details:rotate-90"
      />
      {gt`View details`}
    </summary>
  );
}

export function Consensus({ count }: { count: number | undefined }) {
  const gt = useGT();
  if (!count || count < 2) return null;
  return (
    <span className="text-2xs font-normal text-muted-foreground">{gt`Reviewers in agreement: ${{ count }}`}</span>
  );
}

export function ReviewPanel({
  plan,
  stage,
  details = false,
}: {
  plan: TaskPlan;
  stage: "challenge" | "review";
  details?: boolean;
}) {
  const gt = useGT();
  const { entries, successful, missing } = taskLoopReviewers(plan.run, plan.recipe.presets, stage);
  const native = entries.some((member) => member.threadId || member.status === "skipped");
  if (!entries.length || (!native && stage === "challenge" && entries.length < 2)) return null;
  const note =
    missing && successful ? (
      <p className="text-xs text-muted-foreground">
        {gt`Unavailable reviewers: ${{ count: missing }}. Results from ${{ reviewers: successful }}.`}
      </p>
    ) : null;
  if (!details && stage === "review") return note;
  const list = native ? (
    <ReviewerRows plan={plan} members={entries} />
  ) : (
    <ul className="space-y-0.5 text-xs text-muted-foreground">
      {entries.map(({ selection, name, status }) => (
        <li key={JSON.stringify(selection)} className="flex flex-wrap gap-x-2">
          <bdi>{name}</bdi>
          {name !== selection.model && <bdi>{selection.model}</bdi>}
          <span>
            {status === "timed_out"
              ? gt`Timed out`
              : status === "succeeded"
                ? gt`Succeeded`
                : gt`Failed`}
          </span>
        </li>
      ))}
    </ul>
  );
  if (details) return list;
  return (
    <div className="space-y-1 text-xs text-muted-foreground">
      {note}
      <details className="group/details">
        <ReviewDetailsSummary />
        {list}
      </details>
    </div>
  );
}
