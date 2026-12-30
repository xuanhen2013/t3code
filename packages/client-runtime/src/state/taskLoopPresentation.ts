import type { RepositoryIdentity } from "@t3tools/contracts/environment";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import { truncate } from "@t3tools/shared/String";
import { scrubFeedback } from "@t3tools/shared/telemetryScrub";
import type { ThreadStructureVisibleTurnItem } from "./models.ts";
import { subagentCardDetail } from "./subagentDisplay.ts";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { reviewerPresets } from "@t3tools/contracts/taskLoop";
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

export function taskLoopReviewOrigin(
  status: VcsStatusResult,
): NonNullable<TaskLoopRun["reviewOrigin"]> | null {
  if (!status.isRepo) return null;
  if (status.hasWorkingTreeChanges) return "working_tree";
  const ahead = status.isDefaultRef
    ? status.aheadCount
    : (status.aheadOfDefaultCount ?? status.aheadCount);
  return ahead > 0 ? "branch" : null;
}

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
  const known = (id: string) => settings.modelPresets.some((p) => p.id === id);
  const developer =
    overrides.developerPresetId === undefined
      ? remembered?.developerPresetId
      : overrides.developerPresetId;
  const reviewers = reviewerPresets(overrides, remembered ?? defaults);
  const available = reviewers.reviewerPresetIds.filter(known);
  const requested = overrides.deliveryTarget ?? remembered?.deliveryTarget;
  return {
    developerPresetId:
      locked.has("developerPresetId") ||
      developer === undefined ||
      (developer !== null && !known(developer))
        ? defaults.developerPresetId
        : developer,
    ...reviewerPresets(
      locked.has("reviewerPresetId") ||
        locked.has("reviewerPresetIds") ||
        (reviewers.reviewerPresetIds.length && !available.length)
        ? defaults
        : { reviewerPresetIds: available },
    ),
    reviewMode: locked.has("reviewMode")
      ? defaults.reviewMode
      : (overrides.reviewMode ?? remembered?.reviewMode ?? defaults.reviewMode),
    useWorktree:
      input.isGit && (overrides.useWorktree ?? remembered?.useWorktree ?? input.useWorktree),
    deliveryTarget:
      requested && targets.includes(requested) ? requested : (targets.at(-1) ?? "local_commit"),
  };
}

// Repairs retain the previous candidate while the developer works. A check retry can
// even reuse the same round number, and reviewer receipts carry no snapshot id.
function currentSnapshot(run: TaskLoopRun) {
  return run.phase !== "challenging" &&
    run.phase !== "developing" &&
    run.latestSnapshot?.round === run.badge.round
    ? run.latestSnapshot
    : null;
}

function reviewSnapshot(run: TaskLoopRun) {
  return run.phase === "checking" ? null : currentSnapshot(run);
}

export function taskLoopHasPlanProgress(run: TaskLoopRun) {
  return (
    (run.reviewerSelections?.length ?? 0) > 1 ||
    !!run.reviewPanel?.some(
      (member) => member.stage === "challenge" && (member.threadId || member.status === "skipped"),
    )
  );
}

export function taskLoopReviewers(
  run: TaskLoopRun,
  presets: ServerSettings["modelPresets"],
  stage: "challenge" | "review",
) {
  const ordered = reviewerPresets(run.config).reviewerPresetIds.map((id) =>
    presets.find((preset) => preset.id === id),
  );
  const name = (selection: ModelSelection) => {
    const preset = ordered.find(
      (p) =>
        p &&
        modelSelectionsEqual(selection, {
          instanceId: p.providerInstanceId,
          model: p.model,
          options: p.options,
        }),
    );
    return preset?.alias ?? selection.model;
  };
  const selections = run.reviewerSelections?.length
    ? run.reviewerSelections
    : run.reviewerSelection
      ? [run.reviewerSelection]
      : [];
  const selected = selections.map((selection) => ({
    selection,
    name: name(selection),
    status: null,
  }));
  const receipts = stage === "challenge" || reviewSnapshot(run) ? run.reviewPanel : null;
  const entries = (receipts ?? [])
    .filter((entry) => entry.stage === stage)
    .map((entry) => ({ ...entry, name: name(entry.selection) }));
  const succeeded = entries.filter((entry) => entry.status === "succeeded");
  return {
    selected,
    entries,
    successful: succeeded.map((entry) => entry.name).join(", "),
    missing: entries.filter((entry) => entry.status === "failed" || entry.status === "timed_out")
      .length,
  };
}

export function taskLoopReviewProgress(run: TaskLoopRun, presets: ServerSettings["modelPresets"]) {
  const { entries, selected } = taskLoopReviewers(run, presets, "review");
  // The receipts also include models that could not start. Older runs have only a selection.
  const panel = [
    ...entries,
    ...selected.filter(
      ({ selection }) => !entries.some((entry) => modelSelectionsEqual(entry.selection, selection)),
    ),
  ];
  const snapshot = reviewSnapshot(run);
  const findings =
    run.findings?.filter(
      (item) => item.snapshotId === snapshot?.id && item.round === snapshot.round,
    ) ?? [];
  return panel.map((member) => ({
    selection: member.selection,
    name: member.name,
    status: member.status,
    ...("threadId" in member && member.threadId ? { threadId: member.threadId } : {}),
    ...("skipReason" in member && member.skipReason ? { skipReason: member.skipReason } : {}),
    count: findings.filter((item) =>
      (item.reviewers ?? [item.reviewerSelection]).some((reviewer) =>
        modelSelectionsEqual(reviewer, member.selection),
      ),
    ).length,
  }));
}

export function taskLoopDevelopment(run: TaskLoopRun, presets: ServerSettings["modelPresets"]) {
  const developer = (id: string | null, selection: ModelSelection | null) => {
    const preset = presets.find((p) => p.id === id);
    if (
      preset &&
      (!selection ||
        modelSelectionsEqual(selection, {
          instanceId: preset.providerInstanceId,
          model: preset.model,
          options: preset.options,
        }))
    )
      return preset.alias;
    return selection?.model;
  };
  const children = (run.subtaskRuns ?? []).map((child) => {
    const conflicts = run.subtaskConflictPaths?.filter(
      (path) =>
        child.changedPaths.includes(path) ||
        child.fileScopes.some((scope) => path === scope || path.startsWith(scope + "/")),
    );
    return {
      ...child,
      name: developer(child.developerPresetId, child.developerSelection),
      conflicts,
    };
  });
  const snapshot = currentSnapshot(run);
  const parallel = children.length > 0 && !run.messageId;
  const done = children.filter((item) => item.status === "completed").length;
  const stopped = run.phase === "paused" || run.phase === "failed";
  const subtaskIssue =
    run.statusReason.code === "subtask_scope_violation" ||
    run.statusReason.code === "subtask_merge_conflict" ||
    (parallel &&
      (!!run.subtaskConflictPaths?.length ||
        (run.phase !== "developing" && done !== children.length) ||
        children.some(
          (child) =>
            child.scopeViolationPaths?.length ||
            ["failed", "paused", "cancelled"].includes(child.status),
        )));
  return {
    children,
    skipped: !!run.reviewOrigin && !run.executionThreadId,
    lead: developer(run.config.developerPresetId, run.developerSelection),
    parallel,
    snapshot,
    attention: subtaskIssue || (stopped && !snapshot),
    done,
  };
}

// A new request is a boundary. Don't show the previous round's last reply while the model starts.
export function taskLoopActivity(rows: readonly ThreadStructureVisibleTurnItem[]) {
  return rows.findLast(
    ({ item, visibility }) =>
      visibility !== "inherited" &&
      (item.type === "user_message" ||
        item.type === "assistant_message" ||
        item.type === "file_change" ||
        item.type === "command_execution" ||
        item.type === "file_search" ||
        item.type === "web_search" ||
        item.type === "dynamic_tool" ||
        item.type === "subagent"),
  )?.item;
}

// Only visible assistant prose and file labels reach the summary, never tool arguments or output.
export function taskLoopPreview(text: string | null | undefined) {
  const line = text
    ?.slice(0, 512)
    .trimStart()
    .split(/[\r\n]/, 1)[0];
  if (!line || line.startsWith("```")) return null;
  const plain = subagentCardDetail(line);
  if (!plain) return null;
  const safe = plain
    .replace(/[\p{Cc}\u202a-\u202e\u2066-\u2069]/gu, " ")
    .replace(
      /(?:-----BEGIN |\b(?:Bearer|Basic)\s|(?:api[_-]?key|password|passwd|token|secret|authorization|cookie|access[_-]?key)["']?\s*[:=\s]).*/i,
      "…",
    );
  const preview = truncate(scrubFeedback(safe, []).replaceAll("[redacted]", "…"), 100);
  return /[\p{L}\p{N}]/u.test(preview) ? preview : null;
}

export function taskLoopIsRunning(run: TaskLoopRun) {
  return ["developing", "checking", "reviewing", "delivering"].includes(run.phase);
}

export function taskLoopAcceptsGuidance(run: TaskLoopRun) {
  return (
    run.phase === "awaiting_decision" &&
    ["manual_review", "review_decision", "circuit_breaker"].includes(run.statusReason.code)
  );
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

export function taskLoopReview(run: TaskLoopRun) {
  const snapshot = currentSnapshot(run);
  const reviewed = reviewSnapshot(run);
  const allChecks = run.localChecks ?? [];
  const currentCheck = (check: (typeof allChecks)[number]) =>
    check.snapshotId === snapshot?.id && check.round === snapshot.round;
  const checks = allChecks.filter(currentCheck);
  const blockers: TaskLoopReviewFinding[] = [];
  const low: TaskLoopReviewFinding[] = [];
  const history: TaskLoopReviewFinding[] = [];
  for (const finding of run.findings ?? []) {
    if (
      finding.snapshotId !== reviewed?.id ||
      finding.round !== reviewed.round ||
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
    snapshot,
    checks,
    historyChecks: allChecks.filter((check) => !currentCheck(check)),
    checksPassed: checks.length > 0 && checks.every((check) => check.passed),
    blockers,
    low,
    history,
    resolved: history.filter(
      (finding) => finding.resolvedInRound != null || finding.disposition === "resolved",
    ).length,
  };
}

type ReviewResponse = Extract<TaskLoopResolveDecisionInput, { kind: "review_response" }>;
export type TaskLoopChoice = "choose_a" | "choose_b";

export function taskLoopReviewResponse(
  run: TaskLoopRun,
  action: ReviewResponse["action"],
  choices: ReadonlyMap<string, TaskLoopChoice>,
  text = "",
): Omit<ReviewResponse, "runId" | "expectedRevision"> | null {
  const snapshotId = reviewSnapshot(run)?.id;
  if (!snapshotId || !taskLoopAcceptsGuidance(run)) return null;
  const dispositions: ReviewResponse["dispositions"][number][] = [];
  const response = { kind: "review_response" as const, action, snapshotId, dispositions };
  if (action === "stop_here") return response;
  const { blockers, checksPassed, history } = taskLoopReview(run);
  const deliver = action === "proceed_delivery";
  const note = text.trim();
  if (note.length > 2048) return null;
  if (
    deliver &&
    (!checksPassed ||
      !note ||
      history.some(
        (f) =>
          f.snapshotId === snapshotId && ["fix", "choose_a", "choose_b"].includes(f.disposition),
      ))
  )
    return null;
  if (!deliver && !note && (run.statusReason.code === "circuit_breaker" || !blockers.length))
    return null;
  for (const { id: findingId, kind } of blockers) {
    if (kind === "decision") {
      const choice = choices.get(findingId);
      if (deliver || !choice) return null;
      dispositions.push({ findingId, disposition: choice });
    } else {
      dispositions.push(
        deliver ? { findingId, disposition: "ignore", note } : { findingId, disposition: "fix" },
      );
    }
  }
  return !deliver && note ? { ...response, userGuidance: note } : response;
}

function taskCardFields(card: TaskCardContent) {
  return {
    ...(card.subtasks ? { subtasks: card.subtasks } : {}),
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
    ...(fields.subtasks ? { subtasks: fields.subtasks } : {}),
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
