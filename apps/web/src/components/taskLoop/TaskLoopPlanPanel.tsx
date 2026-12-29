import { useGT } from "gt-react";
import { use } from "react";
import { PlanAnalysis, PlanBody, PlanFooter, PlanHeader } from "./TaskLoopPlanCard";
import { TaskLoopPlanContext } from "./TaskLoopPlanState";

export function TaskLoopPlanPanel({ onClose }: { onClose: () => void }) {
  const plan = use(TaskLoopPlanContext);
  const gt = useGT();
  if (!plan) return null;
  if (plan.run.phase === "challenging") return <PlanAnalysis plan={plan} />;
  if (!plan.document) return null;
  return (
    <section
      key={plan.run.id}
      aria-label={gt`Task plan`}
      data-testid="task-loop-plan-panel"
      className="@container/desk flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <PlanHeader plan={plan} onClose={onClose} />
      <div className="mb-6 min-h-0 flex-1 overflow-y-auto overscroll-contain pt-2 last:mb-0">
        <PlanBody plan={plan} panel />
      </div>
      <PlanFooter plan={plan} panel />
    </section>
  );
}
