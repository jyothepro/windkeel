import type { Pool } from "pg";
import { splitFullName } from "@windkeel/api-contract";
import { withTransaction } from "../factory/db/transaction.js";
import {
  TRIGGER_LABELS,
  type IssueCommand,
  type RunControl,
  applyIssueCommand,
  authorizeLabeler,
  cancelRunForIssue,
} from "../factory/issue-commands.js";
import type { IntakeGitHub, IntakeRepository } from "../factory/issue-intake.js";
import { describeError, type IntakeLog } from "../factory/log.js";
import type { GitHubClient, Issue } from "../github/client.js";
import { getScmConnection } from "../scm/connect.js";
import { createTaskFromIssue } from "./issue-intake.js";
import { recordDelivery } from "./pipeline.js";

export interface ScmIssueEvent {
  connectionId: string;
  deliveryKey: string;
  issueNumber: number;
  actor: string;
  action: "labelled" | "unlabelled" | IssueCommand;
}

export interface ScmIssueEventDeps {
  pool: Pool;
  scm: GitHubClient;
  runs: RunControl & { startRun(engineeringRunId: string): Promise<{ enqueued: boolean }> };
  log: IntakeLog;
}

export interface ScmIssueEventOutcome {
  intent: string;
  reason?: string;
  engineeringTaskId?: string;
}

export async function applyScmIssueEvent(deps: ScmIssueEventDeps, event: ScmIssueEvent): Promise<ScmIssueEventOutcome> {
  const connection = await getScmConnection(deps.pool, event.connectionId);
  if (!connection) return { intent: "ignore", reason: "the repository is no longer connected" };
  const { owner, name } = splitFullName(connection.fullName)!;
  const repository = { id: connection.repositoryId, owner, name };
  const outcome = await act(deps, event, repository);
  await recordDelivery(deps.pool, connection.provider, event.deliveryKey, outcome);
  return outcome;
}

async function act(deps: ScmIssueEventDeps, event: ScmIssueEvent, repository: IntakeRepository): Promise<ScmIssueEventOutcome> {
  const { actor, issueNumber } = event;
  const answer = await deps.scm.getCollaboratorPermission(repository, actor);
  const authorization = await authorizeLabeler({ getCollaboratorPermission: async () => answer }, { repository, actor });
  if (!authorization.ok) return { intent: "ignore", reason: authorization.reason };

  const issue = await readIssue(deps.scm, repository, issueNumber);
  if (!issue) return { intent: "ignore", reason: "the issue cannot be read" };
  const labelled = issue.labels.some((label) => TRIGGER_LABELS.has(label));
  const github = bestEffortComments(deps);

  if (event.action === "labelled") {
    if (!labelled) return { intent: "ignore", reason: "the windkeel label is no longer on the issue" };
    return startFromIssue(deps, github, repository, issue);
  }
  if (event.action === "unlabelled" && labelled) {
    return { intent: "ignore", reason: "the windkeel label is back on the issue" };
  }
  const { action } = event;
  const { outcome, afterCommit } = await withTransaction(deps.pool, (db) => {
    const commandDeps = { db, github, control: deps.runs };
    const input = { repository, issueNumber, actor };
    return action === "approve" || action === "cancel"
      ? applyIssueCommand(commandDeps, {
          ...input,
          command: action,
          authority: { via: "github_permission", permission: authorization.permission },
        })
      : cancelRunForIssue(commandDeps, input);
  });
  await afterCommit();
  return {
    intent: `${action}:${outcome.kind}`,
    ...("taskId" in outcome ? { engineeringTaskId: outcome.taskId } : {}),
    ...("reason" in outcome ? { reason: outcome.reason } : {}),
  };
}

async function startFromIssue(
  deps: ScmIssueEventDeps,
  github: IntakeGitHub,
  repository: IntakeRepository,
  issue: Issue,
): Promise<ScmIssueEventOutcome> {
  const startRun = (runId: string) => deps.runs.startRun(runId);
  const { outcome, afterCommit } = await withTransaction(deps.pool, (db) =>
    createTaskFromIssue({ db, github, startRun }, { repository, issue: { ...issue, labels: [...issue.labels] } }),
  );
  await afterCommit();
  if (outcome.kind === "ignored") return { intent: "ignore", reason: outcome.reason };
  if (outcome.kind === "noop") await startRun(outcome.engineeringRunId);
  return { intent: `create_task:${outcome.kind}`, engineeringTaskId: outcome.taskId };
}

async function readIssue(scm: GitHubClient, repository: IntakeRepository, issueNumber: number): Promise<Issue | null> {
  try {
    return await scm.getIssue(repository, issueNumber);
  } catch (error) {
    if (error instanceof Error && error.name === "NotFoundError") return null;
    throw error;
  }
}

function bestEffortComments(deps: ScmIssueEventDeps): IntakeGitHub {
  return {
    async createIssueComment(repository, issueNumber, body) {
      try {
        return await deps.scm.createIssueComment(repository, issueNumber, body);
      } catch (error) {
        deps.log("issue comment failed", { issueNumber, ...describeError(error) });
        return null;
      }
    },
  };
}
