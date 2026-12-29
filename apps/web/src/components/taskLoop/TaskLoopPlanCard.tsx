import { TASK_CARD_DETAILS_MAX_LENGTH } from "@t3tools/contracts/taskLoop";
import { useGT, useMessages } from "gt-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  ChevronDownIcon,
  ChevronUpIcon,
  DownloadIcon,
  PencilIcon,
  RefreshCwIcon,
  RocketIcon,
  ScanSearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { use, useState } from "react";
import { cn } from "~/lib/utils";
import { buildCollapsedProposedPlanPreviewMarkdown } from "~/proposedPlan";
import { textDirection } from "~/textDirection";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Textarea } from "../ui/textarea";
import { TaskLoopPlanContext, type TaskPlan } from "./TaskLoopPlanState";
import { RecipeStrip, presetName } from "./TaskLoopRecipe";
import { TaskPlanMarkdown } from "./TaskPlanMarkdown";
import { cardLabel, taskLoopReason } from "./taskLoopCopy";

function PlanQuestions({ plan, panel }: { plan: TaskPlan; panel: boolean }) {
  const gt = useGT();
  const questions = plan.draft?.questions ?? [];
  const [collapsed, setCollapsed] = useState(() =>
    questions.every((q) => q.selectedOptionId || q.customNote?.trim()),
  );
  if (!questions.length) {
    return (
      <p className="flex items-center gap-1.5 text-xs text-success-foreground">
        <CheckIcon className="size-3.5 shrink-0" />
        {gt`Repository checked. No critical blind spots found.`}
      </p>
    );
  }
  const expanded = !panel || !collapsed || !!plan.error;
  const title = (
    <span className="flex items-center gap-1.5 font-medium text-task-loop-foreground">
      <ScanSearchIcon className="size-3.5 text-task-loop-foreground" />
      {gt`Quick questions`}
    </span>
  );
  return (
    <div className="space-y-2 text-xs">
      {panel ? (
        <Button
          variant="ghost"
          size="compact"
          aria-expanded={expanded}
          onClick={() => setCollapsed(expanded)}
        >
          {title}
          {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
        </Button>
      ) : (
        <h4>{title}</h4>
      )}
      {expanded &&
        questions.map((q) => (
          <fieldset key={q.id} disabled={plan.busy} className="min-w-0 space-y-1.5 wrap-anywhere">
            <legend className="font-medium" dir={textDirection(q.question)}>
              {q.question}
            </legend>
            <p className="text-2xs leading-relaxed text-muted-foreground">
              {q.evidence} · {q.impact}
            </p>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <RadioGroup
                className="min-w-0 flex-row flex-wrap"
                aria-label={q.question}
                value={q.selectedOptionId ?? ""}
                disabled={plan.busy}
                onValueChange={(selectedOptionId) => plan.answer(q.id, { selectedOptionId })}
              >
                {q.options.map((option) => (
                  <label
                    key={option.id}
                    className={cn(
                      "flex min-w-0 cursor-pointer items-center gap-1.5 rounded-lg border px-2 py-1.5",
                      q.selectedOptionId === option.id
                        ? "border-task-loop/50 bg-task-loop/5"
                        : "border-border bg-background hover:border-task-loop/40",
                    )}
                  >
                    <Radio value={option.id} />
                    <span>{option.label}</span>
                    {option.recommended && (
                      <span className="shrink-0 text-2xs text-task-loop-foreground">{gt`Recommended`}</span>
                    )}
                  </label>
                ))}
              </RadioGroup>
              <div className="min-w-0 flex-1 basis-36">
                <Input
                  size="compact"
                  aria-label={gt`Add a note`}
                  placeholder={gt`Add a note`}
                  maxLength={2048}
                  value={q.customNote ?? ""}
                  onChange={(event) => plan.answer(q.id, { customNote: event.currentTarget.value })}
                />
              </div>
            </div>
          </fieldset>
        ))}
    </div>
  );
}

function PlanEditor({ plan }: { plan: TaskPlan }) {
  const m = useMessages();
  if (!plan.draft) return null;
  const { fields } = plan.draft;
  return (
    <div className="min-w-0 space-y-2.5 text-xs [&_textarea]:resize-none">
      <label className="grid min-w-0 gap-1">
        <span className="font-medium text-muted-foreground">{m(cardLabel.title)}</span>
        <Input
          size="compact"
          disabled={plan.busy}
          maxLength={160}
          value={fields.title}
          onChange={(event) => plan.edit("title", event.currentTarget.value)}
        />
      </label>
      {(["goal", "nonGoals", "acceptance"] as const).map((key) => (
        <label key={key} className="grid min-w-0 gap-1">
          <span className="font-medium text-muted-foreground">{m(cardLabel[key])}</span>
          <Textarea
            size="compact"
            rows={key === "goal" ? 6 : 2}
            disabled={plan.busy}
            maxLength={key === "goal" ? TASK_CARD_DETAILS_MAX_LENGTH : undefined}
            value={fields[key]}
            onChange={(event) => plan.edit(key, event.currentTarget.value)}
          />
        </label>
      ))}
    </div>
  );
}

export function PlanHeader({
  plan,
  onClose,
  summary,
}: {
  plan: TaskPlan;
  onClose?: () => void;
  summary?: { expanded: boolean; toggle: () => void };
}) {
  const gt = useGT();
  const { editable, editing, busy, document, draft, act, download } = plan;
  if (!document || !draft) return null;
  const title = draft.fields.title;
  const edit = editing ? gt`Save` : gt`Edit`;
  const refresh = gt`Update from latest chat`;
  const discard = gt`Discard plan`;
  const save = gt`Save as .md`;
  const showing = plan.layout === "open";
  const open =
    plan.layout === "sheet" ? gt`Open details` : showing ? gt`Shown on right` : gt`Open on right`;
  const full = gt`Show full plan`;
  const collapse = gt`Show less`;
  return (
    <header className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2 @[480px]/desk:px-4">
      <div className="flex min-w-0 flex-1 items-center gap-2">
        <Badge variant="secondary">{gt`Task plan`}</Badge>
        {summary ? (
          <Button
            variant="ghost"
            size="compact"
            className="min-w-0 shrink"
            aria-label={summary.expanded ? collapse : full}
            aria-expanded={summary.expanded}
            onClick={summary.toggle}
          >
            <span className="truncate" dir={textDirection(title)}>
              {title}
            </span>
            {summary.expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
          </Button>
        ) : (
          !onClose && (
            <SharedTooltipTrigger
              label={title}
              render={
                <h3 className="min-w-0 truncate text-sm font-medium" dir={textDirection(title)} />
              }
            >
              {title}
            </SharedTooltipTrigger>
          )
        )}
      </div>
      <div
        className={cn(
          "flex min-w-0 items-center gap-0.5",
          editable && !onClose && "@max-[470px]/desk:order-last @max-[470px]/desk:w-full",
        )}
      >
        {editable && (
          <>
            <Button
              size="compact"
              variant="ghost-muted"
              disabled={busy}
              aria-label={refresh}
              title={refresh}
              onClick={() => void act("refresh")}
            >
              <RefreshCwIcon />
              <span
                className={cn(
                  "hidden max-w-36 truncate @max-[470px]/desk:max-w-28 @[710px]/desk:inline",
                  onClose ? "@[430px]/desk:inline" : "@max-[470px]/desk:inline",
                )}
              >
                {refresh}
              </span>
            </Button>
            <Button
              size="compact"
              variant={editing ? "secondary" : "ghost-muted"}
              disabled={busy}
              aria-label={edit}
              title={edit}
              onClick={editing ? () => void act("save") : plan.startEditing}
            >
              {editing ? <CheckIcon /> : <PencilIcon />}
              <span
                className={cn(
                  "hidden max-w-20 truncate @[580px]/desk:inline",
                  onClose ? "@[380px]/desk:inline" : "@max-[470px]/desk:inline",
                )}
              >
                {edit}
              </span>
            </Button>
          </>
        )}
        <Button
          size="compact"
          variant="ghost-muted"
          aria-label={save}
          title={save}
          onClick={download}
        >
          <DownloadIcon />
          <span
            className={cn(
              "hidden max-w-24 truncate @[660px]/desk:inline",
              onClose && "@[530px]/desk:inline",
            )}
          >
            {save}
          </span>
        </Button>
        {editable && (
          <Button
            size="compact"
            variant="ghost-destructive"
            disabled={busy}
            aria-label={discard}
            title={discard}
            onClick={() => void act("cancel")}
          >
            <Trash2Icon />
          </Button>
        )}
      </div>
      {onClose ? (
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      ) : (
        <Button
          size="compact"
          variant={showing ? "secondary" : "outline"}
          aria-label={open}
          aria-expanded={showing}
          title={open}
          onClick={plan.openPlan}
        >
          <span className="hidden @[310px]/desk:inline">{open}</span>
          {showing ? <CheckIcon /> : <ArrowUpRightIcon />}
        </Button>
      )}
    </header>
  );
}

function PlanReader({ plan, panel }: { plan: TaskPlan; panel: boolean }) {
  const m = useMessages();
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const { document } = plan;
  if (!document) return null;
  const collapsible = !panel && plan.editable && document.long;
  const preview = collapsible && !expanded;
  const text = preview
    ? buildCollapsedProposedPlanPreviewMarkdown(document.markdown, { maxLines: 10 }, m)
    : panel
      ? document.markdown
      : document.body;
  return (
    <>
      <div className={cn("relative min-w-0", preview && "max-h-64 overflow-hidden")}>
        <TaskPlanMarkdown plan={plan} text={text} />
        {preview && (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-9 bg-linear-to-t from-card to-transparent" />
        )}
      </div>
      {collapsible && (
        <div className="mt-1.5 flex justify-center">
          <Button
            size="compact"
            variant="ghost-muted"
            aria-expanded={expanded}
            data-scroll-anchor-ignore
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? gt`Show less` : gt`Show full plan`}
            {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
          </Button>
        </div>
      )}
    </>
  );
}

export function PlanBody({ plan, panel = false }: { plan: TaskPlan; panel?: boolean }) {
  return (
    <div className="min-w-0 space-y-3 px-3 pb-3 @[480px]/desk:px-4">
      {plan.editable && (
        <div className="rounded-xl bg-muted/45 px-3 py-2.5">
          <PlanQuestions plan={plan} panel={panel} />
        </div>
      )}
      {plan.editing ? <PlanEditor plan={plan} /> : <PlanReader plan={plan} panel={panel} />}
    </div>
  );
}

export function PlanFooter({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { editable, busy, error, recipe, run } = plan;
  if (!editable) return null;
  return (
    <footer className="shrink-0 border-t border-border/80 px-2.5 py-2">
      {error && (
        <p role="alert" className="mb-1.5 text-xs text-destructive-foreground">
          {error}
        </p>
      )}
      <div className="flex min-w-0 items-end gap-1.5">
        <RecipeStrip recipe={recipe} run={run} disabled={busy} />
        <Button
          size="sm-pill"
          data-testid="task-loop-confirm"
          disabled={busy}
          onClick={() => void plan.act("launch")}
        >
          <RocketIcon className="size-3.5" />
          <span className="max-w-40 truncate">{gt`Start from plan`}</span>
        </Button>
      </div>
    </footer>
  );
}

function PlanSummary({ plan }: { plan: TaskPlan }) {
  const [expanded, setExpanded] = useState(false);
  return (
    <>
      <PlanHeader plan={plan} summary={{ expanded, toggle: () => setExpanded(!expanded) }} />
      {expanded && <PlanBody plan={plan} />}
    </>
  );
}

export function PlanAnalysis({ plan }: { plan: TaskPlan }) {
  const m = useMessages();
  const gt = useGT();
  const { run, recipe, busy } = plan;
  const reviewer = presetName(
    recipe,
    "reviewerPresetId",
    run.reviewerSelection?.model ?? gt`Reviewer`,
  );
  return (
    <div
      className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-card/70 px-3 py-2 text-xs"
      role="status"
    >
      <ScanSearchIcon className="size-4 shrink-0 text-task-loop" />
      <span>{m(taskLoopReason.challenge_started)}</span>
      <span className="min-w-0 flex-1 truncate text-muted-foreground">{reviewer}</span>
      <Button
        size="compact"
        variant="ghost"
        disabled={busy}
        onClick={() => void plan.act("cancel")}
      >{gt`Cancel`}</Button>
    </div>
  );
}

export function TaskLoopPlanCard() {
  const plan = use(TaskLoopPlanContext);
  const gt = useGT();
  if (!plan) return null;
  if (plan.run.phase === "challenging") return <PlanAnalysis plan={plan} />;
  if (!plan.document) return null;
  return (
    <section
      aria-label={gt`Task plan`}
      data-testid="task-loop-plan-card"
      className="@container/desk min-w-0 rounded-2xl border border-border/80 bg-card/70"
    >
      {plan.editable ? (
        <>
          <PlanHeader plan={plan} />
          <PlanBody plan={plan} />
          <PlanFooter plan={plan} />
        </>
      ) : (
        <PlanSummary plan={plan} />
      )}
    </section>
  );
}
