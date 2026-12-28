import type { Pool, PoolClient } from "pg";
import { getEngineeringRun, type EngineeringRun } from "./repositories.js";
import { findFixableRun } from "./review-fix.js";
import {
  deleteOpenCiFailures,
  insertReviewFeedbackRow,
  markReviewFeedbackNotified,
  selectOpenCiFailures,
  selectVerifiedSha,
  type ReviewFeedbackRow,
} from "./stores/review-feedback-store.js";

type Queryable = Pool | PoolClient;

export const MAX_AUTOMATIC_CI_FIXES = 2;

export const CI_FIX_ACTOR = "failing CI";

const FAILING_CONCLUSIONS: ReadonlySet<string> = new Set(["failure", "timed_out"]);

const MAX_REPORT_CHARS = 4000;

export interface CiCheckFacts {
  id: number;
  name: string;
  headSha: string;
  conclusion: string | null;
  title?: string | null | undefined;
  summary?: string | null | undefined;
  text?: string | null | undefined;
  url?: string | null | undefined;
}

export interface CheckState {
  name: string;
  status: string;
  conclusion: string | null;
}

export type FixableRun = { run: EngineeringRun; repositoryId: string };

export type CiCheckNote =
  | { kind: "ignored"; reason: string }
  | { kind: "recorded" | "duplicate" | "passed"; found: FixableRun; headSha: string };

export type CiFixPlan =
  | { kind: "wait"; reason: string }
  | { kind: "clear" }
  | { kind: "fix"; failing: ReviewFeedbackRow[]; attempt: number }
  | { kind: "capped"; failing: ReviewFeedbackRow[]; unnotified: ReviewFeedbackRow[] };

export function isWindkeelCheck(name: string): boolean {
  return /^(?:windkeel|orqon)\//i.test(name);
}

function isFailingConclusion(conclusion: string | null | undefined): boolean {
  return FAILING_CONCLUSIONS.has((conclusion ?? "").toLowerCase());
}

function checkReport(check: CiCheckFacts): string {
  const parts = [check.title, check.summary, check.text]
    .map((part) => (part ?? "").trim())
    .filter((part, index, all) => part !== "" && all.indexOf(part) === index);
  const conclusion = (check.conclusion ?? "failure").replace(/_/g, " ");
  const report = parts.length > 0 ? parts.join("\n\n") : `The check ended with "${conclusion}" and reported no details.`;
  return report.slice(0, MAX_REPORT_CHARS);
}

export async function noteCiCheck(
  db: Queryable,
  input: { repositoryId: string; pullNumber: number; check: CiCheckFacts },
): Promise<CiCheckNote> {
  const { check } = input;
  if (isWindkeelCheck(check.name)) return { kind: "ignored", reason: `${check.name} is Windkeel's own check` };
  const found = await findFixableRun(db, { repositoryId: input.repositoryId, pullNumber: input.pullNumber });
  if ("kind" in found) return { kind: "ignored", reason: found.reason };
  const verified = await selectVerifiedSha(db, found.run.id);
  const headSha = check.headSha.toLowerCase();
  if (!verified || verified.toLowerCase() !== headSha) {
    return {
      kind: "ignored",
      reason: `check ${check.name} ran on ${headSha.slice(0, 12)}, not on the commit run ${found.run.id} verified`,
    };
  }
  if (!isFailingConclusion(check.conclusion)) {
    await deleteOpenCiFailures(db, input.repositoryId, input.pullNumber, headSha, [check.name]);
    return { kind: "passed", found, headSha };
  }
  const inserted = await insertReviewFeedbackRow(db, {
    repositoryId: input.repositoryId,
    pullNumber: input.pullNumber,
    engineeringRunId: found.run.id,
    feedbackKey: `check:${check.id}`,
    kind: "ci_failure",
    author: check.name.slice(0, 100),
    body: checkReport(check),
    path: null,
    line: null,
    url: check.url?.slice(0, 500) ?? null,
    state: headSha,
  });
  return { kind: inserted ? "recorded" : "duplicate", found, headSha };
}

async function automaticCiFixStreak(db: Queryable, run: EngineeringRun): Promise<number> {
  let streak = 0;
  let current: EngineeringRun | null = run;
  while (current?.followUp?.cause === "ci_failure" && streak <= MAX_AUTOMATIC_CI_FIXES) {
    streak += 1;
    current = await getEngineeringRun(db, current.followUp.followsRunId);
  }
  return streak;
}

export async function planCiFix(
  db: Queryable,
  found: FixableRun,
  headSha: string,
  checks: readonly CheckState[],
): Promise<CiFixPlan> {
  const pullNumber = found.run.prNumber!;
  const others = checks.filter((check) => !isWindkeelCheck(check.name));
  const running = others.filter((check) => check.status !== "completed");
  if (running.length > 0) {
    return { kind: "wait", reason: `${running.length} check${running.length === 1 ? " is" : "s are"} still running` };
  }
  const failingNow = new Set(others.filter((check) => isFailingConclusion(check.conclusion)).map((check) => check.name));
  const open = await selectOpenCiFailures(db, found.repositoryId, pullNumber, headSha);
  const recovered = [...new Set(open.map((row) => row.author))].filter((name) => !failingNow.has(name));
  await deleteOpenCiFailures(db, found.repositoryId, pullNumber, headSha, recovered);
  const failing = open.filter((row) => failingNow.has(row.author));
  if (failing.length === 0) return { kind: "clear" };
  const streak = await automaticCiFixStreak(db, found.run);
  if (streak >= MAX_AUTOMATIC_CI_FIXES) {
    const told = new Set(failing.filter((row) => row.notifiedAt !== null).map((row) => row.author));
    return { kind: "capped", failing, unnotified: failing.filter((row) => row.notifiedAt === null && !told.has(row.author)) };
  }
  return { kind: "fix", failing, attempt: streak + 1 };
}

export async function markCiFailuresNotified(db: Queryable, rows: readonly ReviewFeedbackRow[]): Promise<void> {
  await markReviewFeedbackNotified(db, rows.map((row) => row.id));
}
