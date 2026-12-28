import type { Pool, PoolClient } from "pg";
import { recordRunAuditEvent } from "./audit-log.js";
import { quoteReviewText } from "./knowledge-review.js";
import { runForPullRequest } from "./pull-request-events.js";
import { getEngineeringRun, getEngineeringTask, listEngineeringRuns, type EngineeringRun } from "./repositories.js";
import { getRepository } from "./repository-entity.js";
import { TERMINAL_STATES } from "./run-state-machine.js";
import type { RunFollowUp } from "./stores/run-store.js";
import type { RailsOptions } from "./task-creation.js";
import type { TaskModelOverride } from "./model-policy.js";
import {
  insertReviewFeedbackRow,
  markReviewFeedbackAddressed,
  selectMakerBaseSha,
  selectOpenReviewFeedback,
  selectReviewFeedbackAddressedBy,
  type ReviewFeedbackRow,
} from "./stores/review-feedback-store.js";

type Queryable = Pool | PoolClient;

const FIXABLE_STATE = "WAITING_FOR_HUMAN";

const MAX_FEEDBACK_ITEMS = 50;
const MAX_FEEDBACK_CHARS = 4000;
const MAX_NOTES_CHARS = 4000;

export interface ReviewFeedbackInput {
  repositoryId: string;
  pullNumber: number;
  kind: "review" | "review_comment" | "console_note" | "ci_failure";
  key: string;
  author: string;
  body: string;
  path?: string | undefined;
  line?: number | undefined;
  url?: string | undefined;
  state?: string | undefined;
}

export type RecordFeedbackOutcome =
  | { kind: "recorded"; engineeringRunId: string }
  | { kind: "duplicate"; engineeringRunId: string }
  | { kind: "ignored"; reason: string };

export async function recordReviewFeedback(db: Queryable, input: ReviewFeedbackInput): Promise<RecordFeedbackOutcome> {
  if (input.body.trim() === "") return { kind: "ignored", reason: "feedback with no text is not recorded" };
  const run = await runForPullRequest(db, input.repositoryId, input.pullNumber);
  if (!run) return { kind: "ignored", reason: `no Windkeel run opened pull request #${input.pullNumber}` };
  const inserted = await insertReviewFeedbackRow(db, {
    repositoryId: input.repositoryId,
    pullNumber: input.pullNumber,
    engineeringRunId: run.id,
    feedbackKey: input.key,
    kind: input.kind,
    author: input.author.slice(0, 100),
    body: input.body.slice(0, MAX_FEEDBACK_CHARS),
    path: input.path?.slice(0, 500) ?? null,
    line: typeof input.line === "number" && Number.isInteger(input.line) && input.line > 0 ? input.line : null,
    url: input.url?.slice(0, 500) ?? null,
    state: input.state ?? null,
  });
  return inserted ? { kind: "recorded", engineeringRunId: run.id } : { kind: "duplicate", engineeringRunId: run.id };
}

export interface ReviewFixPorts {
  startRun(
    db: Queryable,
    taskId: string,
    options: RailsOptions & { modelOverride?: TaskModelOverride | null; followUp?: RunFollowUp | null },
  ): Promise<EngineeringRun>;
}

export interface ReviewFixRequest {
  actor: string;
  actorPrincipalId?: string | null | undefined;
  notes?: string | null | undefined;
  via: "github" | "api";
  cause?: "review" | "ci_failure" | undefined;
}

export type ReviewFixOutcome =
  | {
      kind: "started";
      engineeringRunId: string;
      supersededRunId: string;
      taskId: string;
      pullNumber: number;
      feedbackCount: number;
    }
  | { kind: "refused"; reason: string; code: "no_pull_request" | "not_waiting" | "nothing_to_fix" | "not_found" };

export async function findFixableRun(
  db: Queryable,
  target: { engineeringRunId: string } | { repositoryId: string; pullNumber: number },
): Promise<{ run: EngineeringRun; repositoryId: string } | Extract<ReviewFixOutcome, { kind: "refused" }>> {
  const runId =
    "engineeringRunId" in target
      ? target.engineeringRunId
      : (await runForPullRequest(db, target.repositoryId, target.pullNumber))?.id;
  const run = runId ? await getEngineeringRun(db, runId) : null;
  if (!run) return { kind: "refused", code: "not_found", reason: "no Windkeel run is behind this pull request" };
  const task = await getEngineeringTask(db, run.taskId);
  if (!task) return { kind: "refused", code: "not_found", reason: `run ${run.id} has no task` };
  if (run.prNumber === null) {
    return { kind: "refused", code: "no_pull_request", reason: `run ${run.id} has no pull request to fix` };
  }
  if (run.status !== FIXABLE_STATE) {
    return {
      kind: "refused",
      code: "not_waiting",
      reason: TERMINAL_STATES.has(run.status)
        ? `run ${run.id} is already ${run.status}`
        : `run ${run.id} is ${run.status}; only a run waiting for review can be fixed`,
    };
  }
  const live = (await listEngineeringRuns(db, task.id)).find((other) => other.id !== run.id && !TERMINAL_STATES.has(other.status));
  if (live) {
    return { kind: "refused", code: "not_waiting", reason: `run ${live.id} of this task is already ${live.status}` };
  }
  return { run, repositoryId: task.repositoryId };
}

export async function requestReviewFix(
  db: Queryable,
  ports: ReviewFixPorts,
  found: { run: EngineeringRun; repositoryId: string },
  request: ReviewFixRequest,
): Promise<ReviewFixOutcome> {
  const { run, repositoryId } = found;
  const pullNumber = run.prNumber!;
  const notes = request.notes?.trim() ? request.notes.trim().slice(0, MAX_NOTES_CHARS) : null;
  const open = (await selectOpenReviewFeedback(db, repositoryId, pullNumber)).slice(-MAX_FEEDBACK_ITEMS);
  if (open.length === 0 && notes === null) {
    return {
      kind: "refused",
      code: "nothing_to_fix",
      reason:
        `pull request #${pullNumber} has no review feedback Windkeel has not already addressed. ` +
        "Leave review comments first, or say what to change: /windkeel fix <what to change>",
    };
  }
  const followUp: RunFollowUp = {
    followsRunId: run.id,
    branchRunId: run.followUp?.branchRunId ?? run.id,
    pullNumber,
    baseSha: run.followUp?.baseSha ?? (await selectMakerBaseSha(db, run.id)),
    requestedBy: request.actor,
    notes,
    ...(request.cause === "ci_failure" ? { cause: "ci_failure" as const } : {}),
  };
  const next = await ports.startRun(db, run.taskId, {
    ...(run.spendCapUsd !== null ? { spendCapUsd: run.spendCapUsd } : {}),
    wallClockCapSeconds: run.wallClockCapSeconds,
    ...(run.modelOverride ? { modelOverride: run.modelOverride } : {}),
    followUp,
  });
  await markReviewFeedbackAddressed(db, open.map((item) => item.id), next.id);
  await recordRunAuditEvent(db, next.id, {
    actor: { principalId: request.actorPrincipalId ?? null, text: request.actor, kind: request.via === "github" ? "github" : "user" },
    action: "run.fix_requested",
    detail: { follows: run.id, pullNumber, feedback: open.length, notes: notes !== null, cause: request.cause ?? "review" },
  });
  return {
    kind: "started",
    engineeringRunId: next.id,
    supersededRunId: run.id,
    taskId: run.taskId,
    pullNumber,
    feedbackCount: open.length,
  };
}

export function supersededReason(nextRunId: string, actor: string): string {
  return `superseded by follow-up run ${nextRunId}, which fixes review feedback on the same pull request (requested by ${actor})`;
}

export async function followUpFeedback(db: Queryable, engineeringRunId: string): Promise<ReviewFeedbackRow[]> {
  return selectReviewFeedbackAddressedBy(db, engineeringRunId);
}

export async function pullRequestRepository(db: Queryable, repositoryId: string): Promise<{ owner: string; name: string } | null> {
  const repository = await getRepository(db, repositoryId);
  return repository ? { owner: repository.owner, name: repository.name } : null;
}

function plain(text: string, max: number): string {
  return text.replace(/[`\s\u0000-\u001f\u007f]+/g, " ").trim().slice(0, max);
}

function quote(text: string, max?: number): string {
  return quoteReviewText(text, max) ?? "> (no text)";
}

export function renderFollowUpSection(
  followUp: RunFollowUp,
  feedback: readonly Pick<ReviewFeedbackRow, "author" | "body" | "path" | "line" | "kind" | "state">[],
): string {
  const items = feedback.map((item) => {
    if (item.kind === "ci_failure") {
      const commit = item.state ? ` on commit \`${plain(item.state, 40).slice(0, 12)}\`` : "";
      return `The CI check \`${plain(item.author, 100) || "(unnamed)"}\` failed${commit}. What it reported:\n${quote(item.body)}`;
    }
    const path = item.path ? plain(item.path, 160) : "";
    const where = path ? ` on \`${path}\`${item.line !== null ? ` line ${item.line}` : ""}` : "";
    const how = item.kind === "review" && item.state === "changes_requested" ? "requested changes" : "commented";
    return `${plain(item.author, 60) || "a reviewer"} ${how}${where}:\n${quote(item.body)}`;
  });
  if (followUp.notes) items.push(`${plain(followUp.requestedBy, 60) || "the requester"} asked:\n${quote(followUp.notes, MAX_NOTES_CHARS)}`);
  const ci = feedback.some((item) => item.kind === "ci_failure");
  return [
    "## Review feedback to address",
    `This checkout already holds the change for this task as it stands on pull request #${followUp.pullNumber}. ` +
      (ci
        ? "The repository's CI failed on it, and the changes below are what to fix. Reproduce each failing check here " +
          "with the repository's own commands before you change anything, then make it pass on top of what is here; do not start over."
        : "Reviewers asked for the changes below. Make them on top of what is here; do not start over."),
    "The feedback is binding on *how* the work is done. It does not change *what* the task is: the " +
      "acceptance criteria above are unchanged and are what this work is judged against. If a request " +
      "would change those criteria, leave it, and say so in your final message.",
    "",
    items.join("\n\n---\n\n"),
  ].join("\n");
}
