import type { Pool, PoolClient } from "pg";
import {
  CI_FIX_ACTOR,
  MAX_AUTOMATIC_CI_FIXES,
  markCiFailuresNotified,
  noteCiCheck,
  planCiFix,
  type CheckState,
  type CiCheckFacts,
  type IntakeGitHub,
} from "@windkeel/factory/runs";
import { fixReviewFeedback, type FixControl } from "./review-fix.js";

export interface CheckLister {
  listCheckRuns(
    repository: { owner: string; name: string },
    headSha: string,
  ): Promise<readonly CheckState[]>;
}

export interface CiCheckResult {
  outcome: string;
  afterCommit: () => Promise<void>;
}

const NOTHING = async (): Promise<void> => {};

export async function handleCiCheck(
  deps: { db: Pool | PoolClient; control: FixControl; github: IntakeGitHub; checks: CheckLister },
  target: { repositoryId: string; repository: { owner: string; name: string }; pullNumber: number },
  check: CiCheckFacts,
): Promise<CiCheckResult> {
  const note = await noteCiCheck(deps.db, { repositoryId: target.repositoryId, pullNumber: target.pullNumber, check });
  if (note.kind === "ignored") return { outcome: `ignored:${note.reason}`, afterCommit: NOTHING };
  const checks = await deps.checks.listCheckRuns(target.repository, note.headSha);
  const plan = await planCiFix(deps.db, note.found, note.headSha, checks);
  switch (plan.kind) {
    case "wait":
      return { outcome: `${note.kind}:waiting`, afterCommit: NOTHING };
    case "clear":
      return { outcome: `${note.kind}:clear`, afterCommit: NOTHING };
    case "capped": {
      if (plan.unnotified.length === 0) return { outcome: `${note.kind}:capped`, afterCommit: NOTHING };
      await markCiFailuresNotified(deps.db, plan.failing);
      const names = [...new Set(plan.unnotified.map((row) => row.author))];
      return {
        outcome: `${note.kind}:capped`,
        afterCommit: () =>
          deps.github.createIssueComment(target.repository, target.pullNumber, cappedComment(names)).then(() => undefined),
      };
    }
    case "fix": {
      const names = [...new Set(plan.failing.map((row) => row.author))];
      const result = await fixReviewFeedback(
        { db: deps.db, control: deps.control, github: deps.github },
        { engineeringRunId: note.found.run.id },
        { actor: CI_FIX_ACTOR, via: "github", ci: { checks: names, attempt: plan.attempt, of: MAX_AUTOMATIC_CI_FIXES } },
      );
      return { outcome: `ci_fix:${result.outcome.kind}`, afterCommit: result.afterCommit };
    }
  }
}

function cappedComment(names: readonly string[]): string {
  const list = names.map((name) => `\`${name.replace(/`/g, "")}\``).join(", ");
  return (
    `**CI is still failing after ${MAX_AUTOMATIC_CI_FIXES} automatic fixes: ${list}.** Windkeel won't try again ` +
    "on its own. Comment `/windkeel fix` to have it try once more, and add what you know about the cause."
  );
}
