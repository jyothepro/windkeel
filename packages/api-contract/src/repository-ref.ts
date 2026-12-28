export type ScmProvider = "github" | "gitlab" | "bitbucket";

const BITBUCKET_HOST = "bitbucket.org";

export const SCM_NAMES: Record<ScmProvider, string> = {
  github: "GitHub",
  gitlab: "GitLab",
  bitbucket: "Bitbucket",
};

export interface ScmLocation {
  provider: ScmProvider;
  host: string;
  path: string;
}

export function splitFullName(fullName: string): { owner: string; name: string } | null {
  const parts = fullName.split("/");
  if (parts.length < 2 || parts.some((part) => part === "")) return null;
  if (parts.length > 2 && !parts[0]!.includes(".")) return null;
  return { owner: parts.slice(0, -1).join("/"), name: parts.at(-1)! };
}

export function scmLocation(fullName: string): ScmLocation | null {
  const split = splitFullName(fullName);
  if (!split) return null;
  const slash = split.owner.indexOf("/");
  if (slash === -1) return { provider: "github", host: "github.com", path: fullName };
  const host = split.owner.slice(0, slash);
  return {
    provider: host === BITBUCKET_HOST ? "bitbucket" : "gitlab",
    host,
    path: fullName.slice(slash + 1),
  };
}

export function scmProviderOf(repository: { owner: string }): ScmProvider {
  return scmLocation(`${repository.owner}/repository`)?.provider ?? "github";
}

const PULL_REQUEST_SEGMENT: Record<ScmProvider, string> = {
  github: "pull",
  gitlab: "-/merge_requests",
  bitbucket: "pull-requests",
};

export function pullRequestSegment(provider: ScmProvider): string {
  return PULL_REQUEST_SEGMENT[provider];
}

export function pullRequestHeadRef(fullName: string, pullNumber: number): string | null {
  const provider = scmLocation(fullName)?.provider ?? "github";
  if (provider === "bitbucket") return null;
  return provider === "gitlab" ? `merge-requests/${pullNumber}/head` : `pull/${pullNumber}/head`;
}

export function pullRequestWebUrl(fullName: string, pullNumber: number | null): string | null {
  const at = scmLocation(fullName);
  if (!at || pullNumber === null) return null;
  return `https://${at.host}/${at.path}/${PULL_REQUEST_SEGMENT[at.provider]}/${pullNumber}`;
}

export function pullRequestDiffUrl(pullRequestUrl: string): string {
  if (pullRequestUrl.includes("/-/merge_requests/")) return `${pullRequestUrl}/diffs`;
  return `${pullRequestUrl}/${pullRequestUrl.includes("/pull-requests/") ? "diff" : "files"}`;
}

export function issueWebUrl(fullName: string, issueNumber: number): string | null {
  const at = scmLocation(fullName);
  if (!at || at.provider === "bitbucket") return null;
  return `https://${at.host}/${at.path}/${at.provider === "gitlab" ? "-/" : ""}issues/${issueNumber}`;
}
