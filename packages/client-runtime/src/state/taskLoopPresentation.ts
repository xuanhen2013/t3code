import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { ServerSettings } from "@t3tools/contracts/settings";
import type {
  ChallengeQuestion,
  TaskCardContent,
  TaskCardPatch,
  TaskLoopConfig,
  TaskLoopConfigPatch,
  TaskLoopDeliveryTarget,
  TaskLoopResolveDecisionInput,
  TaskLoopReviewFinding,
  TaskLoopRun,
} from "@t3tools/contracts/taskLoop";

export function taskLoopTargets(repository: RepositoryIdentity | null | undefined, isGit: boolean) {
  const targets: TaskLoopDeliveryTarget[] = ["local_commit"];
  if (!isGit || !repository) return targets;
  const remote = repository.locator.remoteUrl;
  if (repository.provider === "gitee" || /(?:@|\/\/)(?:[^/\s@]+@)?gitee\.com[/:]/i.test(remote))
    targets.push("gitee_push");
  else if (
    repository.provider === "github" ||
    repository.provider === "gitlab" ||
    /(?:@|\/\/)(?:[^/\s@]+@)?(?:github\.com|gitlab\.[a-z0-9.-]+)[/:]/i.test(remote)
  )
    targets.push("pull_request");
  return targets;
}

export function taskLoopRecipe(input: {
  settings: Pick<ServerSettings, "taskLoopDefaults" | "modelPresets">;
  remembered: TaskLoopConfig | undefined;
  overrides: TaskLoopConfigPatch;
  locked: ReadonlySet<keyof TaskLoopConfig>;
  targets: readonly TaskLoopDeliveryTarget[];
  isGit: boolean;
  useWorktree: boolean;
}): TaskLoopConfig {
  const { remembered, settings, locked, overrides, targets } = input;
  const defaults = settings.taskLoopDefaults;
  const preset = (key: "developerPresetId" | "reviewerPresetId") => {
    if (locked.has(key)) return defaults[key];
    const id = overrides[key] === undefined ? remembered?.[key] : overrides[key];
    return id === null || (id && settings.modelPresets.some((p) => p.id === id))
      ? id
      : defaults[key];
  };
  const requested = overrides.deliveryTarget ?? remembered?.deliveryTarget;
  return {
    developerPresetId: preset("developerPresetId"),
    reviewerPresetId: preset("reviewerPresetId"),
    reviewMode: locked.has("reviewMode")
      ? defaults.reviewMode
      : (overrides.reviewMode ?? remembered?.reviewMode ?? defaults.reviewMode),
    useWorktree:
      input.isGit && (overrides.useWorktree ?? remembered?.useWorktree ?? input.useWorktree),
    deliveryTarget:
      requested && targets.includes(requested) ? requested : (targets.at(-1) ?? "local_commit"),
  };
}

export function taskLoopHistoryCutoff(run: TaskLoopRun | null) {
  return run &&
    run.phase !== "failed" &&
    run.phase !== "cancelled" &&
    run.phase !== "challenging" &&
    run.phase !== "awaiting_card" &&
    (run.phase !== "paused" || run.executionThreadId)
    ? run.throughMessageId
    : null;
}

export function taskPlanMarkdown(
  card: TaskCardContent,
  labels: Record<"scope" | "nonGoals" | "codeAnchors" | "acceptance", string>,
) {
  const sections = [card.goal];
  const append = (label: string, items: readonly string[]) => {
    if (items.length)
      sections.push(`## ${label}\n\n${items.map((item) => `- ${item}`).join("\n")}`);
  };
  append(labels.scope, card.scope);
  append(labels.nonGoals, card.nonGoals);
  append(
    labels.codeAnchors,
    card.codeAnchors.map(({ path, line, note }) => {
      const label = path.replace(/([\\[\]])/g, "\\$1").replace(/[\r\n]/g, " ");
      const destination = path
        .replace(/\p{Surrogate}/gu, "\uFFFD")
        .replaceAll("\\", "/")
        .split("/")
        .map((segment) => encodeURIComponent(segment).replaceAll("(", "%28").replaceAll(")", "%29"))
        .join("/");
      return `[${label}${line ? `:${line}` : ""}](${destination}${line ? `#L${line}` : ""}) ${note}`;
    }),
  );
  append(labels.acceptance, card.acceptance);
  const body = sections.join("\n\n");
  const markdown = `# ${card.title.replace(/[\r\n]+/g, " ")}\n\n${body}`;
  return {
    body,
    markdown,
    long: body.length > 900 || body.split(/\r\n?|\n/).filter((line) => line.trim()).length > 14,
  };
}

export function taskPlanQuote(text: string, question: string) {
  const quote = text.trim().replace(/\r\n?/g, "\n").replace(/^/gm, "> ");
  return `${quote}\n\n${question.trim()}`;
}

export function taskLoopColor(run: TaskLoopRun) {
  return run.phase === "checking" ? "violet" : run.badge.color;
}

const priority = { amber: 0, blue: 1, violet: 2, green: 3, none: 4 };
export function taskLoopPriority(run: TaskLoopRun) {
  return priority[taskLoopColor(run)];
}

export function taskLoopReview(run: TaskLoopRun) {
  const snapshotId = run.latestSnapshot?.id;
  const allChecks = run.localChecks ?? [];
  const checkSnapshot = snapshotId ?? allChecks.at(-1)?.snapshotId;
  const checks = allChecks.filter((check) => check.snapshotId === checkSnapshot);
  const blockers: TaskLoopReviewFinding[] = [];
  const low: TaskLoopReviewFinding[] = [];
  const history: TaskLoopReviewFinding[] = [];
  for (const finding of run.findings ?? []) {
    if (
      finding.snapshotId !== snapshotId ||
      finding.disposition !== "open" ||
      finding.resolvedInRound != null
    ) {
      history.push(finding);
    } else if (finding.kind !== "decision" && finding.severity === "low") {
      low.push(finding);
    } else {
      blockers.push(finding);
    }
  }
  return {
    checks,
    historyChecks: allChecks.filter((check) => check.snapshotId !== checkSnapshot),
    checksPassed: !!snapshotId && checks.length > 0 && checks.every((check) => check.passed),
    blockers,
    low,
    history,
    resolved: history.filter(
      (finding) => finding.resolvedInRound != null || finding.disposition === "resolved",
    ).length,
  };
}

type ReviewResponse = Extract<TaskLoopResolveDecisionInput, { kind: "review_response" }>;
export type TaskLoopChoice = Omit<ReviewResponse["dispositions"][number], "findingId">;

export function taskLoopReviewResponse(
  run: TaskLoopRun,
  action: ReviewResponse["action"],
  choices: ReadonlyMap<string, TaskLoopChoice>,
  guidance = "",
): Omit<ReviewResponse, "runId" | "expectedRevision"> | null {
  const snapshotId = run.latestSnapshot?.id;
  const code = run.statusReason.code;
  if (
    !snapshotId ||
    run.phase !== "awaiting_decision" ||
    !["manual_review", "review_decision", "circuit_breaker"].includes(code)
  )
    return null;
  const dispositions: ReviewResponse["dispositions"][number][] = [];
  const response = { kind: "review_response" as const, action, snapshotId, dispositions };
  if (action === "stop_here") return response;
  const { blockers, checksPassed, history } = taskLoopReview(run);
  const deliver = action === "proceed_delivery";
  if (
    deliver &&
    (!checksPassed ||
      history.some(
        (f) =>
          f.snapshotId === snapshotId && ["fix", "choose_a", "choose_b"].includes(f.disposition),
      ))
  )
    return null;
  const userGuidance = code === "circuit_breaker" && !deliver ? guidance.trim() : "";
  if (code === "circuit_breaker" && !deliver && !userGuidance) return null;
  let fixing = false;
  for (const finding of blockers) {
    const choice = choices.get(finding.id);
    const disposition = choice?.disposition ?? "fix";
    const chosen = disposition === "choose_a" || disposition === "choose_b";
    if ((finding.kind === "decision") !== chosen) return null;
    if (disposition === "ignore" || disposition === "false_positive") {
      const note = choice?.note?.trim();
      if (!note) return null;
      dispositions.push({ findingId: finding.id, disposition, note });
    } else {
      if (deliver) return null;
      fixing = true;
      dispositions.push({ findingId: finding.id, disposition });
    }
  }
  if (!deliver && !fixing && !userGuidance) return null;
  return userGuidance ? { ...response, userGuidance } : response;
}

function taskCardFields(card: TaskCardContent) {
  return {
    title: card.title,
    goal: card.goal,
    scope: card.scope,
    nonGoals: card.nonGoals.join("\n"),
    acceptance: card.acceptance.join("\n"),
    codeAnchors: card.codeAnchors,
    deliveryTarget: card.deliveryTarget,
  };
}

export function editTaskCard(card: TaskCardContent, questions: readonly ChallengeQuestion[]) {
  const fields = taskCardFields(card);
  return { fields, base: fields, questions };
}

function optionPatch(question: ChallengeQuestion): TaskCardPatch {
  return (
    question.options.find((option) => option.id === question.selectedOptionId)?.cardPatch ?? {}
  );
}

export function answerTaskQuestion(
  state: ReturnType<typeof editTaskCard>,
  id: string,
  answer: Partial<Pick<ChallengeQuestion, "selectedOptionId" | "customNote">>,
) {
  const questions = state.questions.map((q) => (q.id === id ? { ...q, ...answer } : q));
  const before = state.questions.find((q) => q.id === id);
  const after = questions.find((q) => q.id === id);
  if (!before || !after || before.selectedOptionId === after.selectedOptionId)
    return { ...state, questions };
  // Recompute only fields touched by this choice. Preserve edits made to unrelated answers.
  const affected = new Set(Object.keys({ ...optionPatch(before), ...optionPatch(after) }));
  const patch: TaskCardPatch = {};
  for (const question of questions) Object.assign(patch, optionPatch(question));
  const fields = { ...state.fields };
  for (const key of ["title", "goal", "nonGoals", "acceptance"] as const) {
    if (!affected.has(key)) continue;
    const value = patch[key];
    fields[key] =
      value === undefined ? state.base[key] : typeof value === "string" ? value : value.join("\n");
  }
  if (affected.has("scope")) fields.scope = patch.scope ?? state.base.scope;
  if (affected.has("codeAnchors")) fields.codeAnchors = patch.codeAnchors ?? state.base.codeAnchors;
  if (affected.has("deliveryTarget"))
    fields.deliveryTarget = patch.deliveryTarget ?? state.base.deliveryTarget;
  return { ...state, fields, questions };
}

const lines = (text: string) =>
  text
    .split("\n")
    .map((v) => v.trim())
    .filter(Boolean);

export function taskCardSubmission({ fields, questions }: ReturnType<typeof editTaskCard>) {
  const card: TaskCardContent = {
    title: fields.title.trim(),
    goal: fields.goal.trim(),
    scope: fields.scope,
    nonGoals: lines(fields.nonGoals),
    codeAnchors: fields.codeAnchors,
    acceptance: lines(fields.acceptance),
    deliveryTarget: fields.deliveryTarget,
  };
  const answers = questions.map(({ id, selectedOptionId, customNote }) => ({
    id,
    selectedOptionId,
    customNote: customNote?.trim() || null,
  }));
  const unanswered = answers.find((a) => !a.selectedOptionId && !a.customNote);
  return { card, answers, unanswered };
}
