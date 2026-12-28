import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { pullRequestHeadRef, scmLocation } from "@windkeel/api-contract";
import type { WindkeelApi } from "../client/api.js";
import type { RemoteIo } from "./remote.js";

export interface CheckoutTarget {
  runId: string;
  fullName: string;
  prNumber: number;
  headRef: string;
  verifiedSha: string | null;
}

export interface CheckoutPlan {
  branch: string;
  dir: string;
  commands: string[][];
}

export function checkoutPlan(target: CheckoutTarget, cwd: string, dir?: string): CheckoutPlan {
  const branch = `windkeel/pr-${target.prNumber}`;
  const repoName = target.fullName.split("/").pop() ?? "repo";
  const worktree = dir ? resolve(cwd, dir) : resolve(cwd, "..", `${repoName}-pr-${target.prNumber}`);
  return {
    branch,
    dir: worktree,
    commands: [
      ["git", "fetch", "origin", `+${target.headRef}:${branch}`],
      ["git", "worktree", "add", worktree, branch],
    ],
  };
}

export function shellLine(command: readonly string[]): string {
  return command.map((part) => (/^[\w@%+=:,./-]+$/.test(part) ? part : `'${part.replace(/'/g, `'\\''`)}'`)).join(" ");
}

export function originMatches(originUrl: string, fullName: string): boolean {
  const cleaned = originUrl.trim().replace(/\.git$/, "").replace(/\/$/, "").toLowerCase();
  const at = scmLocation(fullName);
  const path = (at?.path ?? fullName).toLowerCase();
  if (!cleaned.endsWith(`/${path}`) && !cleaned.endsWith(`:${path}`)) return false;
  return !at || at.provider === "github" || cleaned.slice(0, -path.length - 1).split(/[/@:]/).includes(at.host.toLowerCase());
}

export interface Git {
  run(args: readonly string[], cwd: string): { status: number; stdout: string; stderr: string };
}

export const systemGit: Git = {
  run(args, cwd) {
    const result = spawnSync("git", args, { cwd, encoding: "utf8" });
    return { status: result.status ?? 1, stdout: result.stdout ?? "", stderr: result.stderr ?? (result.error?.message ?? "") };
  },
};

interface ReportShape {
  task?: { id?: string };
  verifications?: Array<{ candidateSha?: string; verdictOfRecord?: boolean }>;
}

export async function resolveCheckoutTarget(api: WindkeelApi, runId: string): Promise<CheckoutTarget | { problem: string }> {
  const detail = await api.getRun(runId);
  const report = detail.report as ReportShape;
  const taskId = report.task?.id;
  if (!taskId) return { problem: `run ${runId} has no task in its report` };
  const runs = await api.listRuns({ task: taskId, limit: "200" });
  const summary = runs.items.find((run) => run.id === runId);
  if (!summary) return { problem: `run ${runId} is not visible to this token` };
  if (summary.prNumber === null) {
    return { problem: `run ${runId} has no pull request yet (${summary.status}); there is nothing to check out until verification passes and the PR opens` };
  }
  if (summary.prMergedAt) return { problem: `run ${runId}'s pull request #${summary.prNumber} is already merged; check out the default branch instead` };
  if (!summary.repositoryId) return { problem: `run ${runId} carries no repository id` };
  const repository = await findRepository(api, summary.repositoryId);
  if (!repository) return { problem: `repository ${summary.repositoryId} is not visible to this token` };
  const headRef = pullRequestHeadRef(repository, summary.prNumber);
  if (!headRef) {
    return { problem: `${repository} is on Bitbucket, which has no pull request refs to fetch; check out the pull request's branch with git instead` };
  }
  const verified = report.verifications?.find((v) => v.verdictOfRecord)?.candidateSha ?? null;
  return { runId, fullName: repository, prNumber: summary.prNumber, headRef, verifiedSha: verified };
}

async function findRepository(api: WindkeelApi, repositoryId: string): Promise<string | null> {
  let cursor: string | undefined;
  for (let page = 0; page < 50; page += 1) {
    const listed = await api.listRepositories(cursor);
    const found = listed.items.find((repo) => repo.id === repositoryId);
    if (found) return found.fullName;
    if (!listed.hasNextPage || !listed.endCursor) return null;
    cursor = listed.endCursor;
  }
  return null;
}

export async function checkoutCommand(
  api: WindkeelApi,
  io: RemoteIo,
  runId: string,
  options: { dir?: string; print?: boolean; cwd?: string; git?: Git } = {},
): Promise<number> {
  const target = await resolveCheckoutTarget(api, runId);
  if ("problem" in target) {
    io.err(target.problem);
    return 1;
  }
  const cwd = options.cwd ?? process.cwd();
  const plan = checkoutPlan(target, cwd, options.dir);
  if (options.print) {
    io.out(`# ${target.fullName} pull request #${target.prNumber}, inside a clone of ${target.fullName}`);
    for (const command of plan.commands) io.out(shellLine(command));
    return 0;
  }

  const git = options.git ?? systemGit;
  const origin = git.run(["remote", "get-url", "origin"], cwd);
  if (origin.status !== 0) {
    io.err(`not inside a git clone with an origin remote; cd into a clone of ${target.fullName}, or use --print`);
    return 1;
  }
  if (!originMatches(origin.stdout, target.fullName)) {
    io.err(`this clone's origin is ${origin.stdout.trim()}, not ${target.fullName}; cd into a clone of ${target.fullName}`);
    return 1;
  }
  for (const command of plan.commands) {
    const [, ...args] = command;
    const ran = git.run(args, cwd);
    if (ran.status !== 0) {
      io.err(`${shellLine(command)} failed:\n${ran.stderr.trim()}`);
      return 1;
    }
  }
  const head = git.run(["rev-parse", plan.branch], cwd).stdout.trim();
  io.out(`Checked out pull request #${target.prNumber} on ${plan.branch} in ${plan.dir}`);
  if (target.verifiedSha && head && head !== target.verifiedSha) {
    io.out(
      `Note: the pull request's head ${head.slice(0, 12)} is not the commit Windkeel verified ` +
        `(${target.verifiedSha.slice(0, 12)}); someone pushed after verification.`,
    );
  } else if (target.verifiedSha) {
    io.out(`This is the verified commit ${target.verifiedSha.slice(0, 12)}.`);
  }
  io.out(`cd ${shellLine([plan.dir])}`);
  io.out(`Remove it later with: git worktree remove ${shellLine([plan.dir])}`);
  return 0;
}
