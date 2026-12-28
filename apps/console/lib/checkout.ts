export interface LocalCheckout {
  cli: string;
  git: string[];
}

export function localCheckout(runId: string, fullName: string | null | undefined, prNumber: number | null | undefined): LocalCheckout | null {
  if (!fullName || !prNumber) return null;
  const repoName = fullName.split("/").pop() ?? "repo";
  const branch = `windkeel/pr-${prNumber}`;
  return {
    cli: `windkeel checkout ${runId}`,
    git: [`git fetch origin +pull/${prNumber}/head:${branch}`, `git worktree add ../${repoName}-pr-${prNumber} ${branch}`],
  };
}
