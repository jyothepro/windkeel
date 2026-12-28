import type { Pool, PoolClient } from "pg";
import {
  findFixableRun,
  pullRequestRepository,
  requestReviewFix,
  startNewRun,
  supersededReason,
  type IntakeGitHub,
  type ReviewFixOutcome,
} from "@windkeel/factory/runs";

export interface FixControl {
  startRun(engineeringRunId: string): Promise<{ enqueued: boolean }>;
  cancel(engineeringRunId: string, reason: string): Promise<unknown>;
}

export interface FixResult {
  outcome: ReviewFixOutcome;
  afterCommit: () => Promise<void>;
}

const NOTHING = async (): Promise<void> => {};

export async function fixReviewFeedback(
  deps: { db: Pool | PoolClient; control: FixControl; github?: IntakeGitHub | undefined },
  target: { engineeringRunId: string } | { repositoryId: string; pullNumber: number },
  request: { actor: string; actorPrincipalId?: string | null; notes?: string | null; via: "github" | "api"; replyOnRefusal?: boolean },
): Promise<FixResult> {
  const github = deps.github;
  const found = await findFixableRun(deps.db, target);
  if ("kind" in found) {
    const pull = "pullNumber" in target ? target : null;
    const ref = request.replyOnRefusal && pull && github ? await pullRequestRepository(deps.db, pull.repositoryId) : null;
    return {
      outcome: found,
      afterCommit: ref && pull && github ? () => refuse(github, ref, pull.pullNumber, found.reason) : NOTHING,
    };
  }
  const ref = github ? await pullRequestRepository(deps.db, found.repositoryId) : null;
  const pullNumber = found.run.prNumber!;
  const outcome = await requestReviewFix(deps.db, { startRun: (db, taskId, options) => startNewRun(db, taskId, options) }, found, request);
  if (outcome.kind !== "started") {
    return {
      outcome,
      afterCommit: request.replyOnRefusal && ref && github ? () => refuse(github, ref, pullNumber, outcome.reason) : NOTHING,
    };
  }
  return {
    outcome,
    afterCommit: async () => {
      await deps.control.cancel(outcome.supersededRunId, supersededReason(outcome.engineeringRunId, request.actor));
      await deps.control.startRun(outcome.engineeringRunId);
      if (!github || !ref) return;
      const what =
        outcome.feedbackCount === 0
          ? "what you asked for"
          : `${outcome.feedbackCount} piece${outcome.feedbackCount === 1 ? "" : "s"} of review feedback`;
      await github.createIssueComment(
        ref,
        outcome.pullNumber,
        `**Fixing ${what}, requested by @${request.actor}.** Run \`${outcome.engineeringRunId}\` starts from this ` +
          "pull request's head, makes the changes, and is verified again against the same criteria. " +
          "It pushes to this pull request only if verification passes.",
      );
    },
  };
}

async function refuse(github: IntakeGitHub, ref: { owner: string; name: string }, pullNumber: number, reason: string): Promise<void> {
  await github.createIssueComment(ref, pullNumber, `**Nothing to fix yet.** ${reason.charAt(0).toUpperCase()}${reason.slice(1)}.`);
}
