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
  EllipsisIcon,
  ScanSearchIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { use, useState } from "react";
import { cn } from "~/lib/utils";
import { buildCollapsedProposedPlanPreviewMarkdown } from "~/proposedPlan";
import { textDirection } from "~/textDirection";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { composerFloatingLayerProps } from "../chat/composerEventScope";
import { Radio, RadioGroup } from "../ui/radio-group";
import { Menu, MenuItem, MenuPopup, MenuTrigger } from "../ui/menu";
import { TaskLoopPlanContext, type TaskPlan } from "./TaskLoopPlanState";
import { RecipePopover, presetName } from "./TaskLoopRecipe";
import { Consensus, ReviewPanel } from "./ReviewPanel";
import {
  taskLoopHasPlanProgress,
  taskLoopReviewers,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import { TaskPlanMarkdown } from "./TaskPlanMarkdown";
import { cardLabel, taskLoopReason } from "./taskLoopCopy";

function PlanQuestions({ plan, panel }: { plan: TaskPlan; panel: boolean }) {
  const gt = useGT();
  const questions = plan.draft?.questions ?? [];
  const [collapsed, setCollapsed] = useState(() =>
    questions.every((q) => q.selectedOptionId || q.customNote?.trim()),
  );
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
              {q.question} <Consensus count={q.consensusCount} />
            </legend>
            <p className="flex flex-wrap gap-x-3 text-2xs leading-relaxed text-muted-foreground">
              <bdi>{q.evidence}</bdi>
              <bdi>{q.impact}</bdi>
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

// Chromium wraps pasted lines in divs and inserts a placeholder br in each blank
// one. innerText counts that blank twice, while textContent drops all line breaks.
function planText(element: HTMLElement): string {
  if (!element.firstElementChild) return element.textContent;
  let text = "";
  for (const node of element.childNodes) {
    if (node instanceof HTMLBRElement) {
      if (node.nextSibling) text += "\n";
    } else if (node instanceof HTMLElement) {
      if (node.previousSibling && (node.tagName === "DIV" || node.tagName === "P")) text += "\n";
      text += planText(node);
    } else text += node.textContent;
  }
  return text;
}

function PlanEditor({ plan }: { plan: TaskPlan }) {
  const m = useMessages();
  if (!plan.draft) return null;
  const { fields } = plan.draft;
  return (
    <div className="min-w-0 space-y-2.5 text-xs">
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
        <div key={key} className="grid min-w-0 gap-1">
          <span className="font-medium text-muted-foreground">{m(cardLabel[key])}</span>
          <div
            role="textbox"
            aria-label={m(cardLabel[key])}
            aria-multiline="true"
            aria-disabled={plan.busy}
            contentEditable={plan.busy ? false : "plaintext-only"}
            dir="auto"
            className={cn(
              "max-h-64 min-w-0 overflow-y-auto rounded-md border border-input bg-background px-2.5 py-1 leading-5 whitespace-pre-wrap outline-none wrap-anywhere focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring/25 aria-disabled:opacity-64 dark:bg-input/32",
              key === "goal" ? "min-h-32" : "min-h-12",
            )}
            ref={(element) => {
              // Reflect edits from the other view without resetting the active caret or IME.
              if (element && planText(element) !== fields[key]) element.textContent = fields[key];
            }}
            onInput={(event) => {
              const element = event.currentTarget;
              const value = planText(element);
              const next = key === "goal" ? value.slice(0, TASK_CARD_DETAILS_MAX_LENGTH) : value;
              if (next !== value) element.textContent = next;
              plan.edit(key, next);
            }}
          />
        </div>
      ))}
    </div>
  );
}

export function PlanHeader({ plan, onClose }: { plan: TaskPlan; onClose?: () => void }) {
  const gt = useGT();
  const { editable, editing, busy, draft, act, download } = plan;
  if (!draft) return null;
  const title = onClose ? gt`Task plan` : draft.fields.title;
  const edit = editing ? gt`Save` : gt`Edit`;
  const save = gt`Save as .md`;
  return (
    <header className="flex min-w-0 items-center gap-1 px-3 py-2 @[480px]/desk:px-4">
      <SharedTooltipTrigger
        label={title}
        render={
          <h3 className="min-w-0 flex-1 truncate text-sm font-medium" dir={textDirection(title)} />
        }
      >
        {title}
      </SharedTooltipTrigger>
      {editable ? (
        <>
          <Button
            size="icon-xs"
            variant={editing ? "secondary" : "ghost-muted"}
            disabled={busy}
            aria-label={edit}
            title={edit}
            onClick={editing ? () => void act("save") : plan.startEditing}
          >
            {editing ? <CheckIcon /> : <PencilIcon />}
          </Button>
          <Menu>
            <MenuTrigger
              render={<Button size="icon-xs" variant="ghost-muted" aria-label={gt`More actions`} />}
            >
              <EllipsisIcon />
            </MenuTrigger>
            <MenuPopup align="end">
              <MenuItem disabled={busy} onClick={() => void act("refresh")}>
                <RefreshCwIcon />
                {gt`Update from latest chat`}
              </MenuItem>
              <MenuItem onClick={download}>
                <DownloadIcon />
                {save}
              </MenuItem>
              <MenuItem variant="destructive" disabled={busy} onClick={() => void act("cancel")}>
                <Trash2Icon />
                {gt`Discard plan`}
              </MenuItem>
            </MenuPopup>
          </Menu>
        </>
      ) : (
        <Button
          size="icon-xs"
          variant="ghost-muted"
          aria-label={save}
          title={save}
          onClick={download}
        >
          <DownloadIcon />
        </Button>
      )}
      {onClose && (
        <Button size="icon-xs" variant="ghost-muted" aria-label={gt`Close`} onClick={onClose}>
          <XIcon />
        </Button>
      )}
    </header>
  );
}

function OpenPlan({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  if (plan.layout === "open") return null;
  return (
    <Button size="compact" variant="ghost-muted" onClick={plan.openPlan}>
      {plan.layout === "sheet" ? gt`View details` : gt`View plan on right`}
      <ArrowUpRightIcon />
    </Button>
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

function SubtaskPlan({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const { recipe, draft, busy } = plan;
  const tasks = draft?.fields.subtasks;
  if (!plan.editable || !recipe.config.useWorktree || !recipe.isGit || !tasks || tasks.length < 2)
    return null;
  const locked = recipe.locked.has("developerPresetId");
  const fallback =
    recipe.presets.find((preset) => preset.id === recipe.config.developerPresetId)?.alias ??
    gt`Auto (current chat model)`;
  return (
    <section className="min-w-0 space-y-1 border-t border-border/60 pt-2 text-xs">
      <div className="flex items-center justify-between gap-2">
        <h4 className="font-medium">{gt`Parallel tasks`}</h4>
        <Button
          size="compact"
          variant="ghost-muted"
          disabled={busy}
          onClick={() => plan.setSubtasks([])}
        >
          {gt`Use one developer`}
        </Button>
      </div>
      {tasks.map((item) => {
        const id = locked ? recipe.config.developerPresetId : item.developerPresetId;
        const selected = recipe.presets.find((preset) => preset.id === id);
        return (
          <div key={item.id} className="flex min-w-0 flex-wrap items-center gap-2 py-0.5">
            <div className="flex min-w-0 flex-1 basis-36 flex-wrap items-center gap-1.5">
              <SharedTooltipTrigger
                label={item.goal}
                render={<span dir="auto" className="max-w-full truncate" />}
              >
                {item.title}
              </SharedTooltipTrigger>
              {item.fileScopes.map((scope) => (
                <code
                  key={scope}
                  className="max-w-full rounded bg-muted px-1.5 py-0.5 text-2xs wrap-anywhere text-muted-foreground"
                >
                  {scope}
                </code>
              ))}
            </div>
            <div className="max-w-full">
              <Select
                value={id ?? ""}
                disabled={busy || locked}
                onValueChange={(value) => {
                  if (value !== null)
                    plan.setSubtasks(
                      tasks.map((part) =>
                        part.id === item.id ? { ...part, developerPresetId: value || null } : part,
                      ),
                    );
                }}
              >
                <SelectTrigger size="sm" aria-label={gt`Developer for ${{ title: item.title }}`}>
                  <SelectValue>{selected?.alias ?? fallback}</SelectValue>
                </SelectTrigger>
                <SelectPopup {...composerFloatingLayerProps}>
                  <SelectItem value="">{gt`Use the lead developer`}</SelectItem>
                  {recipe.presets.map((preset) => (
                    <SelectItem key={preset.id} value={preset.id} label={preset.alias}>
                      <bdi>{preset.alias}</bdi>
                    </SelectItem>
                  ))}
                </SelectPopup>
              </Select>
            </div>
          </div>
        );
      })}
    </section>
  );
}

export function PlanBody({ plan, panel = false }: { plan: TaskPlan; panel?: boolean }) {
  return (
    <div className="min-w-0 space-y-3 px-3 pb-3 @[480px]/desk:px-4">
      <ReviewPanel plan={plan} stage="challenge" />
      {plan.editable && !!plan.draft?.questions.length && (
        <div className="rounded-xl bg-muted/45 px-3 py-2.5">
          <PlanQuestions plan={plan} panel={panel} />
        </div>
      )}
      {plan.editing ? <PlanEditor plan={plan} /> : <PlanReader plan={plan} panel={panel} />}
      <SubtaskPlan plan={plan} />
    </div>
  );
}

export function PlanFooter({ plan, panel = false }: { plan: TaskPlan; panel?: boolean }) {
  const gt = useGT();
  const { editable, busy, error, recipe } = plan;
  if (!editable) return null;
  return (
    <footer className="shrink-0 px-3 pb-3 @[480px]/desk:px-4">
      {error && (
        <p role="alert" className="mb-1.5 text-xs text-destructive-foreground">
          {error}
        </p>
      )}
      <div className="flex min-w-0 flex-wrap items-center gap-1.5">
        <Button
          size="sm"
          data-testid="task-loop-confirm"
          disabled={busy}
          onClick={() => void plan.act("launch")}
        >
          {gt`Start work`}
        </Button>
        {!panel && <OpenPlan plan={plan} />}
        <div className="ms-auto">
          <RecipePopover recipe={recipe} disabled={busy} />
        </div>
      </div>
    </footer>
  );
}

function PlanSummary({ plan }: { plan: TaskPlan }) {
  const gt = useGT();
  const [expanded, setExpanded] = useState(false);
  const title = plan.draft?.fields.title;
  if (!title) return null;
  return (
    <>
      <Button
        size="compact"
        variant="ghost-muted"
        className="max-w-full"
        aria-expanded={expanded}
        aria-label={expanded ? gt`Show less` : gt`Show full plan`}
        title={title}
        onClick={() => setExpanded(!expanded)}
      >
        <span
          className="min-w-0 truncate"
          dir={textDirection(title)}
        >{gt`Plan: ${{ title }}`}</span>
        {expanded ? <ChevronUpIcon /> : <ChevronDownIcon />}
      </Button>
      {expanded && (
        <div className="mt-2 border-s border-border">
          <PlanBody plan={plan} />
          <div className="flex items-center gap-1 px-2">
            <Button size="compact" variant="ghost-muted" onClick={plan.download}>
              <DownloadIcon />
              {gt`Save as .md`}
            </Button>
            <OpenPlan plan={plan} />
          </div>
        </div>
      )}
    </>
  );
}

export function PlanAnalysis({ plan }: { plan: TaskPlan }) {
  const m = useMessages();
  const gt = useGT();
  const { run, recipe, busy } = plan;
  const crossReview = (run.reviewerSelections?.length ?? 0) > 1;
  const { selected } = taskLoopReviewers(run, recipe.presets, "challenge");
  return (
    <div
      className="flex min-w-0 items-center gap-2 rounded-xl border border-border bg-card/70 px-3 py-2 text-xs"
      role="status"
    >
      <ScanSearchIcon className="size-4 shrink-0 text-task-loop" />
      <span>{crossReview ? gt`Cross-checking the plan` : m(taskLoopReason.challenge_started)}</span>
      <span className="flex min-w-0 flex-1 flex-wrap gap-x-2.5 text-muted-foreground">
        {selected.length
          ? selected.map(({ name, selection }) => (
              <bdi className="truncate" key={JSON.stringify(selection)}>
                {name}
              </bdi>
            ))
          : presetName(recipe, "reviewerPresetId", gt`Reviewer`)}
      </span>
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
  if (plan.run.phase === "challenging") {
    if (taskLoopHasPlanProgress(plan.run)) return null;
    return (
      <div className="chat-content-lane py-2">
        <PlanAnalysis plan={plan} />
      </div>
    );
  }
  if (!plan.document) return null;
  return (
    <div className="chat-content-lane min-w-0 py-2">
      <section
        aria-label={gt`Task plan`}
        data-testid="task-loop-plan-card"
        className={cn(
          "@container/desk min-w-0",
          plan.editable && "rounded-2xl border border-border/80 bg-card/70",
        )}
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
    </div>
  );
}
