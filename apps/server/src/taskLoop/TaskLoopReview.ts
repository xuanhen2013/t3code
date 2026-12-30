import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type {
  TaskLoopChallengeOutput,
  TaskLoopReviewFinding,
  TaskLoopRun,
} from "@t3tools/contracts/taskLoop";
import { modelSelectionsEqual } from "@t3tools/shared/model";

const normalized = (text: string) =>
  text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s,，。.!！?？:：、;；"'“”‘’]+/gu, " ")
    .trim() || text;

function unique<T>(items: readonly T[], key: (item: T) => string, limit: number) {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const item of items) {
    const id = key(item);
    if (seen.has(id)) continue;
    seen.add(id);
    result.push(item);
    if (result.length === limit) break;
  }
  return result;
}

export function mergeChallenges(outputs: readonly TaskLoopChallengeOutput[]) {
  const primary = outputs[0]!;
  if (outputs.length === 1) return primary;
  const cards = outputs.map((output) => output.card);
  const card = {
    ...primary.card,
    nonGoals: unique(
      cards.flatMap((c) => c.nonGoals),
      normalized,
      32,
    ),
    acceptance: unique(
      cards.flatMap((c) => c.acceptance),
      normalized,
      32,
    ),
    codeAnchors: unique(
      cards.flatMap((c) => c.codeAnchors),
      (anchor) => [anchor.path, anchor.line ?? "", normalized(anchor.note)].join("\0"),
      24,
    ),
  };
  type Question = TaskLoopChallengeOutput["questions"][number];
  const groups = new Map<string, { question: Question; voters: Set<number> }>();
  for (const [index, output] of outputs.entries()) {
    for (const question of output.questions) {
      const key = normalized(question.question);
      const group = groups.get(key) ?? { question, voters: new Set<number>() };
      group.voters.add(index);
      groups.set(key, group);
    }
  }
  const ids = new Set<string>();
  const questions = [...groups.values()]
    .sort((a, b) => b.voters.size - a.voters.size)
    .slice(0, 4)
    .map(({ question, voters }) => {
      // Reviewers often all start at q1. Keep answer keys unique without trusting a model prefix.
      let id = question.id;
      for (let index = 1; ids.has(id); index++) id = "q-" + index;
      ids.add(id);
      return { ...question, id, ...(voters.size > 1 ? { consensusCount: voters.size } : {}) };
    });
  return { card, questions };
}

const rank = { low: 0, medium: 1, high: 2 };

function related(a: TaskLoopReviewFinding, b: TaskLoopReviewFinding) {
  if (
    a.path !== b.path ||
    a.side !== b.side ||
    a.line > (b.endLine ?? b.line) + 5 ||
    b.line > (a.endLine ?? a.line) + 5
  )
    return false;
  if (a.kind === "decision" || b.kind === "decision") {
    return (
      a.kind === b.kind && a.title === b.title && a.optionA === b.optionA && a.optionB === b.optionB
    );
  }
  return a.kind === b.kind || normalized(a.title) === normalized(b.title);
}

export function sameFinding(a: TaskLoopReviewFinding, b: TaskLoopReviewFinding) {
  return (
    related(a, b) ||
    (a.path === b.path &&
      a.kind === b.kind &&
      normalized(a.title) === normalized(b.title) &&
      (a.kind !== "decision" || (a.optionA === b.optionA && a.optionB === b.optionB)))
  );
}

export function closeReviewPanel(run: TaskLoopRun) {
  return (run.reviewPanel ?? []).map((entry) =>
    entry.status === "running" ? { ...entry, status: "failed" as const } : entry,
  );
}

// Old rows may only retain the surviving reviewers. Failed receipts can name a replacement
// preset that was rejected, so never let them grant access to outstanding findings.
export function pinnedReviewers(run?: TaskLoopRun) {
  const receipts = run?.reviewPanel?.filter((entry) => entry.stage === "review") ?? [];
  const pinned: ModelSelection[] = [];
  const add = (selection: ModelSelection) => {
    if (!pinned.some((item) => modelSelectionsEqual(item, selection))) pinned.push(selection);
  };
  if (run?.reviewPanel === undefined) {
    for (const selection of run?.reviewerSelections ?? []) add(selection);
    if (!pinned.length && run?.reviewerSelection) add(run.reviewerSelection);
  }
  for (const receipt of receipts) {
    if (receipt.status === "succeeded") add(receipt.selection);
  }
  for (const finding of run?.findings ?? []) {
    for (const selection of finding.reviewers ?? [finding.reviewerSelection]) add(selection);
  }
  return pinned;
}

export function mergeFindings(outputs: readonly TaskLoopReviewFinding[][]) {
  if (outputs.length === 1) return outputs[0]!;
  // Compare every range in a cluster, including ranges bridged by a later reviewer.
  const findings = outputs.flat();
  const groups: TaskLoopReviewFinding[][] = [];
  for (const finding of findings) {
    const matches = groups.filter((group) => group.some((other) => related(other, finding)));
    const first = matches[0];
    if (!first) {
      groups.push([finding]);
      continue;
    }
    for (const other of matches.slice(1)) {
      first.push(...other);
      groups.splice(groups.indexOf(other), 1);
    }
    first.push(finding);
  }
  return groups
    .map((group) => {
      const reviewers: ModelSelection[] = [];
      let strongest = group[0]!;
      for (const finding of group) {
        if (rank[finding.severity] > rank[strongest.severity]) strongest = finding;
        if (!reviewers.some((s) => modelSelectionsEqual(s, finding.reviewerSelection)))
          reviewers.push(finding.reviewerSelection);
      }
      return { ...strongest, reviewers };
    })
    .sort((a, b) => b.reviewers.length - a.reviewers.length || rank[b.severity] - rank[a.severity]);
}
