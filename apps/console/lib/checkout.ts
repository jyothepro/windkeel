import { pullRequestHeadRef } from "@windkeel/api-contract";

export interface LocalCheckout {
  cli: string;
  git: string[];
}

export function localCheckout(runId: string, fullName: string | null | undefined, prNumber: number | null | undefined): LocalCheckout | null {
  if (!fullName || !prNumber) return null;
  const headRef = pullRequestHeadRef(fullName, prNumber);
  if (!headRef) return null;
  const repoName = fullName.split("/").pop() ?? "repo";
  const branch = `windkeel/pr-${prNumber}`;
  return {
    cli: `windkeel checkout ${runId}`,
    git: [`git fetch origin +${headRef}:${branch}`, `git worktree add ../${repoName}-pr-${prNumber} ${branch}`],
  };
}
