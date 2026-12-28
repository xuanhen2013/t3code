import {
  answerTaskQuestion,
  editTaskCard,
  taskCardSubmission,
} from "@t3tools/client-runtime/state/taskLoopPresentation";
import {
  TASK_CARD_DETAILS_MAX_LENGTH,
  TaskCardContent,
  type TaskCard,
  type TaskLoopConfigPatch,
  type TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import * as Schema from "effect/Schema";
import { useGT, useMessages } from "gt-react";
import { BadgeCheckIcon, ClipboardListIcon, RocketIcon, ScanSearchIcon } from "lucide-react";
import { useState } from "react";
import { cn } from "~/lib/utils";
import { serverEnvironment } from "~/state/server";
import { useAtomCommand } from "~/state/use-atom-command";
import { textDirection } from "~/textDirection";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { Radio, RadioGroup } from "../ui/radio-group";
import { ScrollArea } from "../ui/scroll-area";
import { Textarea } from "../ui/textarea";
import { RecipeStrip, presetName, type Recipe } from "./TaskLoopRecipe";
import { cardLabel, taskLoopFailure, taskLoopReason } from "./taskLoopCopy";

const validCard = Schema.is(TaskCardContent);

function CardSection({ label, value }: { label: string; value: string | readonly string[] }) {
  if (!value.length) return null;
  const text = typeof value === "string" ? value : value.join("\n");
  return (
    <div className="space-y-1">
      <h4 className="font-medium text-muted-foreground">{label}</h4>
      <p dir={textDirection(text)} className="leading-relaxed whitespace-pre-wrap wrap-anywhere">
        {text}
      </p>
    </div>
  );
}

function Anchors({ anchors }: { anchors: TaskCardContent["codeAnchors"] }) {
  const m = useMessages();
  return anchors.length > 0 ? (
    <div className="grid grid-cols-[auto_minmax(0,1fr)] items-baseline gap-2">
      <h4 className="font-medium text-muted-foreground">{m(cardLabel.codeAnchors)}</h4>
      <ul className="min-w-0 space-y-1">
        {anchors.map((anchor) => (
          <li className="wrap-anywhere" key={JSON.stringify(anchor)}>
            <code dir="ltr" className="text-2xs text-task-loop-foreground">
              {anchor.path}
              {anchor.line ? `:${anchor.line}` : ""}
            </code>
            <span className="ms-1 text-muted-foreground">{anchor.note}</span>
          </li>
        ))}
      </ul>
    </div>
  ) : null;
}

export function TaskCardSummary({ card }: { card: TaskCard }) {
  const m = useMessages();
  return (
    <div
      data-testid="task-loop-summary"
      className="max-h-[min(36dvh,18rem)] space-y-3 overflow-y-auto overscroll-contain border-t border-border p-3 text-xs"
    >
      <h3 dir={textDirection(card.title)} className="text-sm font-semibold wrap-anywhere">
        {card.title}
      </h3>
      <CardSection label={m(cardLabel.goal)} value={card.goal} />
      <CardSection label={m(cardLabel.scope)} value={card.scope} />
      <CardSection label={m(cardLabel.nonGoals)} value={card.nonGoals} />
      <CardSection label={m(cardLabel.acceptance)} value={card.acceptance} />
      <Anchors anchors={card.codeAnchors} />
    </div>
  );
}

export function TaskLoopCard({ run, recipe }: { run: TaskLoopRun; recipe: Recipe }) {
  const m = useMessages();
  const gt = useGT();
  const cancel = useAtomCommand(serverEnvironment.cancelTaskLoop, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const back = async () => {
    setBusy(true);
    const result = await cancel({
      environmentId: recipe.environmentId,
      input: { runId: run.id, expectedRevision: run.revision },
    });
    if (result._tag === "Failure") setError(taskLoopFailure(result.cause, m));
    setBusy(false);
  };
  if (run.phase === "challenging") {
    const reviewer = presetName(
      { ...recipe, config: run.config },
      "reviewerPresetId",
      run.reviewerSelection?.model ?? gt`Reviewer`,
    );
    return (
      <div
        className="mb-2 flex flex-wrap items-center gap-2 rounded-xl border border-task-loop/25 bg-background px-3 py-2 text-xs shadow-sm"
        role="status"
      >
        <ScanSearchIcon className="size-4 text-task-loop" />
        <span>{m(taskLoopReason.challenge_started)}</span>
        <span className="min-w-0 flex-1 truncate text-muted-foreground">{reviewer}</span>
        <Button
          size="compact"
          variant="ghost"
          disabled={busy}
          onClick={() => void back()}
        >{gt`Cancel`}</Button>
        {error && <p role="alert">{error}</p>}
      </div>
    );
  }
  return run.phase === "awaiting_card" && run.card ? (
    <ReviewDesk
      key={run.card.cardRevision}
      run={run}
      card={run.card}
      recipe={recipe}
      busy={busy}
      setBusy={setBusy}
      error={error}
      setError={setError}
      onBack={() => void back()}
    />
  ) : null;
}

function ReviewDesk({
  run,
  card,
  recipe,
  busy,
  setBusy,
  error,
  setError,
  onBack,
}: {
  run: TaskLoopRun;
  card: TaskCard;
  recipe: Recipe;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  error: string | null;
  setError: (error: string | null) => void;
  onBack: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const [draft, setDraft] = useState(() => editTaskCard(card, run.questions));
  const [changes, setChanges] = useState<TaskLoopConfigPatch>({});
  const [attempted, setAttempted] = useState(false);
  const update = useAtomCommand(serverEnvironment.updateTaskLoopCard, { reportFailure: false });
  const launch = useAtomCommand(serverEnvironment.launchTaskLoop, { reportFailure: false });
  const { fields, questions } = draft;
  const submission = taskCardSubmission(draft);
  const { unanswered } = submission;
  const invalid = unanswered
    ? m(taskLoopReason.unanswered)
    : !submission.card.acceptance.length || !submission.card.title || !submission.card.goal
      ? gt`Add a title, task details and at least one acceptance criterion.`
      : !validCard(submission.card)
        ? gt`Use up to 32 entries per list and 640 characters per entry.`
        : null;
  const config = {
    ...run.config,
    ...changes,
    deliveryTarget: recipe.targets.includes(fields.deliveryTarget)
      ? fields.deliveryTarget
      : recipe.config.deliveryTarget,
  };
  for (const key of recipe.locked) Object.assign(config, { [key]: recipe.config[key] });
  if (!recipe.isGit) config.useWorktree = false;
  const edit = (key: "title" | "goal" | "nonGoals" | "acceptance", value: string) => {
    setDraft({
      ...draft,
      fields: { ...fields, [key]: value },
      base: { ...draft.base, [key]: value },
    });
  };
  const change = (patch: TaskLoopConfigPatch) => {
    setChanges({ ...changes, ...patch });
    if (patch.deliveryTarget) {
      const deliveryTarget = patch.deliveryTarget;
      setDraft({
        ...draft,
        fields: { ...fields, deliveryTarget },
        base: { ...draft.base, deliveryTarget },
      });
    }
  };
  const confirm = async () => {
    setAttempted(true);
    setError(null);
    if (invalid || busy) return;
    setBusy(true);
    const { environmentId } = recipe;
    const result = await update({
      environmentId,
      input: {
        runId: run.id,
        expectedRevision: run.revision,
        card: { ...submission.card, deliveryTarget: config.deliveryTarget },
        answers: submission.answers,
        config,
      },
    });
    const launched =
      result._tag === "Failure"
        ? result
        : await launch({
            environmentId,
            input: { runId: run.id, expectedRevision: result.value.revision },
          });
    if (launched._tag === "Failure") setError(taskLoopFailure(launched.cause, m));
    setBusy(false);
  };
  return (
    <section
      aria-label={gt`Review task card`}
      data-testid="task-loop-desk"
      className="@container/desk mb-2 grid max-h-[min(32rem,58dvh)] min-w-0 grid-rows-[auto_minmax(0,1fr)_auto_auto] overflow-hidden rounded-2xl border border-task-loop/30 bg-background text-xs shadow-md shadow-task-loop/5"
    >
      <header className="flex items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        {questions.length ? (
          <span className="flex min-w-0 items-center gap-1.5 font-medium text-task-loop-foreground">
            <ScanSearchIcon className="size-4 shrink-0" />
            {gt`30-second review`}
          </span>
        ) : (
          <span className="flex items-center gap-1.5 text-success-foreground">
            <BadgeCheckIcon className="size-4 shrink-0" />
            {gt`Repository checked. No critical blind spots found.`}
          </span>
        )}
        <Button
          type="button"
          size="compact"
          variant="ghost-muted"
          disabled={busy}
          onClick={onBack}
        >{gt`Back to chat`}</Button>
      </header>
      <ScrollArea scrollFade radius="none" className="min-w-0">
        <div
          className={cn(
            "grid min-w-0 grid-cols-1",
            questions.length > 0 &&
              "min-[840px]:@[560px]/desk:h-full min-[840px]:@[560px]/desk:grid-cols-[2fr_3fr]",
          )}
        >
          {questions.length > 0 && (
            <div className="min-w-0 space-y-3 bg-muted/30 p-3 min-[840px]:@[560px]/desk:overflow-y-auto">
              <h3 className="font-semibold">{gt`Quick questions`}</h3>
              {questions.map((q) => (
                <fieldset key={q.id} disabled={busy} className="min-w-0 space-y-1.5 wrap-anywhere">
                  <legend className="font-medium">{q.question}</legend>
                  <p className="text-2xs leading-relaxed text-muted-foreground">
                    {q.evidence} · {q.impact}
                  </p>
                  <RadioGroup
                    aria-label={q.question}
                    value={q.selectedOptionId ?? ""}
                    disabled={busy}
                    onValueChange={(selectedOptionId) =>
                      setDraft(answerTaskQuestion(draft, q.id, { selectedOptionId }))
                    }
                  >
                    {q.options.map((option) => (
                      <label
                        key={option.id}
                        className={cn(
                          "flex cursor-pointer items-center gap-2 rounded-lg border p-2",
                          q.selectedOptionId === option.id
                            ? "border-task-loop/50 bg-task-loop/5"
                            : "border-border bg-background hover:border-task-loop",
                        )}
                      >
                        <Radio value={option.id} />
                        <span className="min-w-0 flex-1">{option.label}</span>
                        {option.recommended && (
                          <span className="text-3xs font-medium text-task-loop-foreground">{gt`Recommended`}</span>
                        )}
                      </label>
                    ))}
                  </RadioGroup>
                  <Input
                    size="compact"
                    aria-label={gt`Add a note`}
                    placeholder={gt`Add a note`}
                    maxLength={2048}
                    value={q.customNote ?? ""}
                    onChange={(event) =>
                      setDraft(
                        answerTaskQuestion(draft, q.id, { customNote: event.currentTarget.value }),
                      )
                    }
                  />
                </fieldset>
              ))}
            </div>
          )}
          <div
            data-testid="task-loop-card"
            className="min-w-0 space-y-2.5 p-3 min-[840px]:@[560px]/desk:overflow-y-auto [&_textarea]:resize-none"
          >
            <div className="flex items-center gap-1.5">
              <ClipboardListIcon className="size-3.5" />
              <h3 className="font-semibold">{gt`Clean task card`}</h3>
            </div>
            <label className="grid grid-cols-[auto_minmax(0,1fr)] items-center gap-2">
              <span className="font-medium text-muted-foreground">{m(cardLabel.title)}</span>
              <Input
                size="compact"
                disabled={busy}
                maxLength={160}
                value={fields.title}
                onChange={(event) => edit("title", event.currentTarget.value)}
              />
            </label>
            <label className="grid min-w-0 gap-1">
              <span className="font-medium text-muted-foreground">{m(cardLabel.goal)}</span>
              <Textarea
                size="compact"
                rows={4}
                disabled={busy}
                value={fields.goal}
                maxLength={TASK_CARD_DETAILS_MAX_LENGTH}
                onChange={(event) => edit("goal", event.currentTarget.value)}
              />
            </label>
            <CardSection label={m(cardLabel.scope)} value={fields.scope} />
            {(["nonGoals", "acceptance"] as const).map((key) => (
              <label key={key} className="grid min-w-0 gap-1">
                <span className="font-medium text-muted-foreground">{m(cardLabel[key])}</span>
                <Textarea
                  size="compact"
                  rows={2}
                  disabled={busy}
                  value={fields[key]}
                  onChange={(event) => edit(key, event.currentTarget.value)}
                />
              </label>
            ))}
            <Anchors anchors={fields.codeAnchors} />
          </div>
        </div>
      </ScrollArea>
      {(error || (attempted && invalid)) && (
        <p role="alert" className="px-3 py-1 text-destructive-foreground">
          {error ?? invalid}
        </p>
      )}
      <footer className="flex min-w-0 items-center gap-1.5 border-t border-border px-2 py-2">
        <RecipeStrip run={run} recipe={{ ...recipe, config, change }} />
        <Button
          type="button"
          size="sm-pill"
          data-testid="task-loop-confirm"
          disabled={busy}
          onClick={() => void confirm()}
        >
          <RocketIcon className="size-3.5" />
          {gt`Launch clean task`}
        </Button>
      </footer>
    </section>
  );
}
