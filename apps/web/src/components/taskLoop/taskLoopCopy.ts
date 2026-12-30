import type { TaskLoopRun } from "@t3tools/contracts/taskLoop";
import { TaskLoopError } from "@t3tools/contracts/taskLoop";
import { EnvironmentAuthorizationError } from "@t3tools/contracts/auth";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { msg } from "gt-react";
import type { MessageResolver } from "~/i18n/messages";

export const taskLoopReason = {
  not_found: msg("This task no longer exists."),
  revision_conflict: msg("The task changed elsewhere. Check the latest version and retry."),
  workspace_busy: msg("Another task is using this workspace."),
  invalid_phase: msg("This action is unavailable at this stage."),
  invalid_answer: msg("Choose an available answer."),
  unanswered: msg("Choose an option or add a note for each question."),
  source_unavailable: msg("The original chat is unavailable."),
  message_unavailable: msg("Enter a requirement or select a chat with messages."),
  project_unavailable: msg("The project is unavailable."),
  workspace_unavailable: msg("Check the workspace path and branch settings."),
  no_changes: msg("No uncommitted changes or commits ahead of the default branch."),
  workspace_changed: msg("The workspace changed. Check the branch before continuing."),
  preset_missing: msg("Choose an existing model preset."),
  provider_unavailable: msg("Connect the selected provider to continue."),
  model_unavailable: msg("Choose an available model."),
  isolation_unavailable: msg("No reviewer can run without tools. Choose a different preset."),
  invalid_output: msg("The reviewer returned an invalid plan. Try again."),
  challenge_timeout: msg("The requirements review timed out. Try again."),
  challenge_failed: msg("The requirements review failed. Check the reviewer."),
  dispatch_failed: msg("Could not start development."),
  execution_failed: msg("Development failed. Check the changes and try again."),
  execution_interrupted: msg("Development was interrupted."),
  restart_interrupted: msg("The server restarted and interrupted the task."),
  storage_error: msg("Could not save the task. Check available disk space."),
  permission_denied: msg("You do not have permission to run this task."),
  challenge_started: msg("Checking for blind spots"),
  card_ready: msg("Confirm the plan"),
  preparing_workspace: msg("Preparing workspace"),
  dispatch_pending: msg("Waiting for the developer"),
  running: msg("Developing"),
  pause_requested: msg("Pausing development"),
  cancel_requested: msg("Cancelling task"),
  user_paused: msg("Paused"),
  user_cancelled: msg("Cancelled by you"),
  execution_cancelled: msg("Execution cancelled"),
  development_completed: msg("Development round complete"),
  checking: msg("Running local checks"),
  reviewing: msg("Reviewing changes"),
  delivering: msg("Delivering changes"),
  subtask_scope_violation: msg("Some changes fall outside the agreed file boundaries."),
  subtask_merge_conflict: msg("These files need attention before the changes can be combined."),
  test_protected: msg("Existing tests or check settings changed"),
  checks_failed: msg("Local checks failed."),
  checks_unconfigured: msg("No local checks are configured."),
  review_decision: msg("Choose how to resolve the review question."),
  manual_review: msg("Review the findings before continuing."),
  circuit_breaker: msg("Your guidance is needed for another round of fixes."),
  review_failed: msg("The changes could not be reviewed."),
  review_timeout: msg("The code review timed out."),
  snapshot_incomplete: msg("Some changes could not be captured for review."),
  ready_to_commit: msg("Confirm the commit in this workspace."),
  gitee_remote_unavailable: msg("No verified Gitee remote. You can still finish locally."),
  commit_failed: msg("Could not verify the commit. Check the branch."),
  push_failed: msg("The commit is local. Check the Gitee remote."),
  delivered_local: msg("Committed locally"),
  delivered_gitee: msg("Pushed to Gitee"),
  ready_for_pr: msg("Ready to open a pull request"),
} satisfies Record<TaskLoopRun["statusReason"]["code"], string>;

const isTaskLoopError = Schema.is(TaskLoopError);
const isAuthorizationError = Schema.is(EnvironmentAuthorizationError);
export function taskLoopFailure(cause: Cause.Cause<unknown>, m: MessageResolver) {
  const error = Cause.squash(cause);
  if (isTaskLoopError(error)) return m(taskLoopReason[error.code]);
  if (isAuthorizationError(error)) return m(taskLoopReason.permission_denied);
  return m(msg("Could not update the task. Check the connection and retry."));
}

export const targetLabel = {
  local_commit: msg("Local commit"),
  gitee_push: msg("Push to Gitee"),
  pull_request: msg("PR / MR"),
};

export const modeLabel = {
  auto: msg("Auto-fix ≤2 rounds"),
  manual: msg("Pause each round"),
};

export const cardLabel = {
  title: msg("Title"),
  goal: msg("Task details"),
  scope: msg("Scope"),
  nonGoals: msg("Exclusions and limits"),
  acceptance: msg("Acceptance criteria"),
  codeAnchors: msg("Code references"),
};
