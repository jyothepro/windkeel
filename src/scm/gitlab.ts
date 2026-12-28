import {
  type CheckRun,
  type CheckRunConclusion,
  type CheckRunOutput,
  type CheckRunStatus,
  type CollaboratorPermission,
  type CommentTarget,
  type CreateCheckRunInput,
  type CreatePullRequestInput,
  type ForbiddenOperation,
  GitHubApiError,
  type GitHubClient,
  type InstallationToken,
  type Issue,
  type IssueComment,
  type ListPullRequestsInput,
  type MintInstallationTokenInput,
  NotFoundError,
  type PullRequest,
  type PullRequestCommit,
  RefusedOperationError,
  type Repository,
  type RepositoryListing,
  type RepositoryRef,
  type UpdateCheckRunInput,
  assertSameRepositoryHead,
} from "../github/client.js";
import { ScmHttp, type ScmFetch } from "./http.js";
import { storedInstallationToken, type StoredTokens } from "./stored-token.js";

export const GITLAB_GIT_USERNAME = "oauth2";

const PAGE_SIZE = 100;
const MAX_PAGES = 10;
const MAX_TREE_PAGES = 50;
const STATUS_DESCRIPTION_LIMIT = 250;
const HEAD_SHA_ATTEMPTS = 4;
const DRAFT_PREFIX = "Draft: ";

export interface GitLabClientOptions {
  readonly host: string;
  readonly path: string;
  readonly projectId?: string | undefined;
  readonly tokens: StoredTokens;
  readonly fetch?: ScmFetch | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

interface RawMergeRequest {
  iid?: number;
  title?: string;
  description?: string | null;
  state?: string;
  draft?: boolean;
  source_branch?: string;
  target_branch?: string;
  source_project_id?: number;
  target_project_id?: number;
  sha?: string | null;
  web_url?: string;
}

interface RawNote {
  id?: number;
  body?: string;
  system?: boolean;
  author?: { username?: string };
}

interface RawStatus {
  id?: number;
  sha?: string;
  name?: string;
  status?: string;
  description?: string | null;
  target_url?: string | null;
}

export interface GitLabProject {
  id: string;
  path: string;
  repository: Repository;
}

function neutraliseQuickActions(body: string): string {
  return body.replace(/^([^\S\n]*)\/(?=[a-z])/gim, "$1&#47;");
}

export class GitLabClient implements GitHubClient {
  readonly name = "gitlab";
  private readonly http: ScmHttp;
  private readonly project: string;
  private readonly noteLocations = new Map<number, string>();
  private readonly statuses = new Map<number, { sha: string; name: string }>();

  constructor(private readonly options: GitLabClientOptions) {
    this.http = new ScmHttp({
      service: "gitlab",
      baseUrl: `https://${options.host}/api/v4`,
      token: options.tokens.api,
      fetch: options.fetch,
      sleep: options.sleep,
    });
    this.project = `/projects/${encodeURIComponent(options.projectId ?? options.path)}`;
  }

  async mintInstallationToken(input: MintInstallationTokenInput): Promise<InstallationToken> {
    return storedInstallationToken(input, this.options.tokens, GITLAB_GIT_USERNAME, this.options.now);
  }

  async getProject(): Promise<GitLabProject> {
    const { body, status } = await this.http.request("GET", this.project, this.options.path);
    const raw = (body ?? {}) as {
      id?: number;
      path_with_namespace?: string;
      default_branch?: string | null;
      web_url?: string;
      forked_from_project?: unknown;
    };
    if (typeof raw.id !== "number" || !raw.path_with_namespace) {
      throw new GitHubApiError(status, this.options.path, "the project record carried no id or path", "gitlab");
    }
    if (!raw.default_branch) {
      throw new GitHubApiError(status, this.options.path, "the project has no default branch yet", "gitlab");
    }
    const { host } = this.options;
    const segments = raw.path_with_namespace.split("/");
    return {
      id: String(raw.id),
      path: raw.path_with_namespace,
      repository: {
        owner: `${host}/${segments.slice(0, -1).join("/")}`,
        name: segments.at(-1)!,
        defaultBranch: raw.default_branch,
        cloneUrl: `https://${host}/${raw.path_with_namespace}.git`,
        htmlUrl: `https://${host}/${raw.path_with_namespace}`,
        fork: raw.forked_from_project !== undefined && raw.forked_from_project !== null,
        permissions: { metadata: "read", contents: "write", issues: "write", pull_requests: "write", checks: "write" },
      },
    };
  }

  async getRepository(_repository: RepositoryRef): Promise<Repository> {
    return (await this.getProject()).repository;
  }

  async getCollaboratorPermission(_repository: RepositoryRef, username: string): Promise<CollaboratorPermission> {
    const members = await this.pages<{ username?: string; access_level?: number; state?: string }>(
      `${this.project}/members/all?query=${encodeURIComponent(username)}`,
      `${this.options.path} members`,
    );
    const level = Math.max(
      0,
      ...members
        .filter((m) => m.username?.toLowerCase() === username.toLowerCase() && (m.state ?? "active") === "active")
        .map((m) => m.access_level ?? 0),
    );
    return { permission: permissionFor(level), roleName: null };
  }

  async getIssue(_repository: RepositoryRef, issueNumber: number): Promise<Issue> {
    const resource = `${this.options.path}#${issueNumber}`;
    const { body } = await this.http.request("GET", `${this.project}/issues/${issueNumber}`, resource);
    const raw = (body ?? {}) as {
      title?: string;
      description?: string | null;
      state?: string;
      labels?: unknown[];
      web_url?: string;
      confidential?: boolean;
      author?: { username?: string };
    };
    if (raw.confidential === true) throw new NotFoundError(`${resource} (confidential issues are not read)`, "gitlab");
    return {
      number: issueNumber,
      title: raw.title ?? "",
      body: raw.description ?? "",
      state: raw.state === "closed" ? "closed" : "open",
      labels: (raw.labels ?? []).filter((label): label is string => typeof label === "string"),
      htmlUrl: raw.web_url ?? `https://${this.options.host}/${this.options.path}/-/issues/${issueNumber}`,
      authorLogin: raw.author?.username ?? "",
    };
  }

  async createIssueComment(
    _repository: RepositoryRef,
    issueNumber: number,
    body: string,
    target: CommentTarget = "issue",
  ): Promise<IssueComment> {
    const at = this.notesPath(issueNumber, target);
    const response = await this.http.request("POST", at, this.noteResource(issueNumber, target), {
      body: neutraliseQuickActions(body),
    });
    return this.note(response.body as RawNote, at, issueNumber, target);
  }

  async updateIssueComment(_repository: RepositoryRef, commentId: number, body: string): Promise<IssueComment> {
    const at = this.noteLocations.get(commentId);
    if (!at) throw new NotFoundError(`note ${commentId} on ${this.options.path}`, "gitlab");
    const [, kind, iid] = /\/(issues|merge_requests)\/(\d+)\/notes$/.exec(at)!;
    const target: CommentTarget = kind === "issues" ? "issue" : "pull_request";
    const response = await this.http.request("PUT", `${at}/${commentId}`, `note ${commentId} on ${this.options.path}`, {
      body: neutraliseQuickActions(body),
    });
    return this.note(response.body as RawNote, at, Number(iid), target);
  }

  async listIssueComments(
    _repository: RepositoryRef,
    issueNumber: number,
    target: CommentTarget = "issue",
  ): Promise<IssueComment[]> {
    const at = this.notesPath(issueNumber, target);
    const notes = await this.pages<RawNote>(`${at}?sort=asc&order_by=created_at`, this.noteResource(issueNumber, target));
    return notes.filter((n) => n.system !== true).map((n) => this.note(n, at, issueNumber, target));
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    assertSameRepositoryHead(input.headRef);
    const { body } = await this.http.request("POST", `${this.project}/merge_requests`, `${this.options.path} merge requests`, {
      source_branch: input.headRef,
      target_branch: input.baseRef,
      title: `${DRAFT_PREFIX}${input.title}`,
      description: neutraliseQuickActions(input.body),
    });
    let raw = body as RawMergeRequest;
    for (let attempt = 1; !raw.sha && raw.iid !== undefined && attempt < HEAD_SHA_ATTEMPTS; attempt += 1) {
      await this.http.sleep(500 * attempt);
      raw = await this.rawMergeRequest(raw.iid);
    }
    return this.mergeRequest(raw);
  }

  async getPullRequest(_repository: RepositoryRef, pullNumber: number): Promise<PullRequest> {
    return this.mergeRequest(await this.rawMergeRequest(pullNumber));
  }

  async getBranchHead(_repository: RepositoryRef, branch: string): Promise<string | null> {
    try {
      const { body } = await this.http.request(
        "GET",
        `${this.project}/repository/branches/${encodeURIComponent(branch)}`,
        `${this.options.path} branch ${branch}`,
      );
      return (body as { commit?: { id?: string } } | undefined)?.commit?.id ?? null;
    } catch (error) {
      if (error instanceof NotFoundError) return null;
      throw error;
    }
  }

  async listFiles(_repository: RepositoryRef, ref: string): Promise<RepositoryListing> {
    const paths: string[] = [];
    for (let page = 1; page <= MAX_TREE_PAGES; page += 1) {
      const { body } = await this.http.request(
        "GET",
        `${this.project}/repository/tree?recursive=true&ref=${encodeURIComponent(ref)}&per_page=${PAGE_SIZE}&page=${page}`,
        `${this.options.path}@${ref} files`,
      );
      const entries = Array.isArray(body) ? (body as Array<{ path?: unknown; type?: unknown }>) : [];
      for (const entry of entries) {
        if (typeof entry.path === "string" && entry.type !== "tree") paths.push(entry.path);
      }
      if (entries.length < PAGE_SIZE) return { paths, truncated: false };
    }
    return { paths, truncated: true };
  }

  async listPullRequests(input: ListPullRequestsInput): Promise<PullRequest[]> {
    const query = new URLSearchParams();
    const state = input.state ?? "open";
    if (state === "open") query.set("state", "opened");
    if (input.headRef) query.set("source_branch", input.headRef);
    const found = await this.pages<RawMergeRequest>(
      `${this.project}/merge_requests?${query}`,
      `${this.options.path} merge requests`,
    );
    return found
      .filter((raw) => raw.source_project_id === raw.target_project_id)
      .map((raw) => this.mergeRequest(raw))
      .filter((pull) => state === "all" || pull.state === state);
  }

  async listPullRequestCommits(_repository: RepositoryRef, pullNumber: number): Promise<PullRequestCommit[]> {
    const resource = `${this.options.path}!${pullNumber} commits`;
    const raw = await this.pages<{ id?: string; author_email?: string; authored_date?: string; parent_ids?: string[] }>(
      `${this.project}/merge_requests/${pullNumber}/commits`,
      resource,
    );
    const commits: PullRequestCommit[] = [];
    for (const commit of raw.reverse()) {
      const sha = commit.id ?? "";
      const parents = commit.parent_ids?.length ? commit.parent_ids : await this.parentsOf(sha, resource);
      commits.push({
        sha,
        authorEmail: commit.author_email ?? "",
        authorLogin: null,
        authoredAt: commit.authored_date ?? "",
        parentCount: parents.length,
      });
    }
    return commits;
  }

  async createCheckRun(input: CreateCheckRunInput): Promise<CheckRun> {
    return this.postStatus(input.headSha, input.name, input);
  }

  async updateCheckRun(input: UpdateCheckRunInput): Promise<CheckRun> {
    const known = this.statuses.get(input.checkRunId);
    if (!known) throw new NotFoundError(`commit status ${input.checkRunId} on ${this.options.path}`, "gitlab");
    return this.postStatus(known.sha, known.name, input);
  }

  async listCheckRuns(_repository: RepositoryRef, headSha: string): Promise<CheckRun[]> {
    const raw = await this.pages<RawStatus>(
      `${this.project}/repository/commits/${headSha}/statuses`,
      `${this.options.path}@${headSha} statuses`,
    );
    return raw.map((status) => this.checkRun(status, headSha, null));
  }

  refuse(operation: ForbiddenOperation): never {
    throw new RefusedOperationError(operation);
  }

  private async postStatus(
    sha: string,
    name: string,
    input: {
      status?: CheckRunStatus;
      conclusion?: CheckRunConclusion;
      detailsUrl?: string;
      output?: CheckRunOutput;
    },
  ): Promise<CheckRun> {
    const state = statusState(input.status, input.conclusion);
    const resource = `${this.options.path}@${sha} status`;
    try {
      const { body } = await this.http.request("POST", `${this.project}/statuses/${sha}`, resource, {
        state,
        name,
        ...(input.detailsUrl ? { target_url: input.detailsUrl } : {}),
        ...(input.output ? { description: input.output.title.slice(0, STATUS_DESCRIPTION_LIMIT) } : {}),
      });
      return this.checkRun(body as RawStatus, sha, input.output ?? null);
    } catch (error) {
      if (!(error instanceof GitHubApiError) || error.status !== 400 || !/cannot transition status/i.test(error.message)) throw error;
      const raw = await this.pages<RawStatus>(`${this.project}/repository/commits/${sha}/statuses`, resource);
      const same = raw.find((status) => status.name === name && status.status === state);
      if (!same) throw error;
      return this.checkRun(same, sha, input.output ?? null);
    }
  }

  private checkRun(raw: RawStatus, sha: string, output: CheckRunOutput | null): CheckRun {
    const id = raw.id ?? 0;
    const state = raw.status ?? "pending";
    this.statuses.set(id, { sha: raw.sha ?? sha, name: raw.name ?? "" });
    const done = state === "success" || state === "failed";
    return {
      id,
      name: raw.name ?? "",
      headSha: raw.sha ?? sha,
      status: done ? "completed" : state === "pending" ? "queued" : "in_progress",
      conclusion: state === "success" ? "success" : state === "failed" ? "failure" : null,
      detailsUrl: raw.target_url ?? null,
      output: output ?? (raw.description ? { title: raw.description, summary: "" } : null),
    };
  }

  private async rawMergeRequest(iid: number): Promise<RawMergeRequest> {
    const { body } = await this.http.request("GET", `${this.project}/merge_requests/${iid}`, `${this.options.path}!${iid}`);
    return (body ?? {});
  }

  private mergeRequest(raw: RawMergeRequest): PullRequest {
    const number = raw.iid ?? 0;
    return {
      number,
      title: raw.title ?? "",
      body: raw.description ?? "",
      state: raw.state === "opened" || raw.state === "locked" ? "open" : "closed",
      draft: raw.draft === true,
      headRef: raw.source_branch ?? "",
      headSha: raw.sha ?? "",
      baseRef: raw.target_branch ?? "",
      htmlUrl: raw.web_url ?? `https://${this.options.host}/${this.options.path}/-/merge_requests/${number}`,
      merged: raw.state === "merged",
    };
  }

  private async parentsOf(sha: string, resource: string): Promise<string[]> {
    const { body } = await this.http.request("GET", `${this.project}/repository/commits/${sha}`, resource);
    return (body as { parent_ids?: string[] } | undefined)?.parent_ids ?? [];
  }

  private notesPath(iid: number, target: CommentTarget): string {
    return `${this.project}/${target === "issue" ? "issues" : "merge_requests"}/${iid}/notes`;
  }

  private noteResource(iid: number, target: CommentTarget): string {
    return `${this.options.path}${target === "issue" ? "#" : "!"}${iid} notes`;
  }

  private note(raw: RawNote, at: string, iid: number, target: CommentTarget): IssueComment {
    const id = raw?.id ?? 0;
    this.noteLocations.set(id, at);
    const kind = target === "issue" ? "issues" : "merge_requests";
    return {
      id,
      body: raw?.body ?? "",
      htmlUrl: `https://${this.options.host}/${this.options.path}/-/${kind}/${iid}#note_${id}`,
      authorLogin: raw?.author?.username ?? "",
    };
  }

  private async pages<T>(path: string, resource: string): Promise<T[]> {
    const all: T[] = [];
    const join = path.includes("?") ? "&" : "?";
    for (let page = 1; page <= MAX_PAGES; page += 1) {
      const { body } = await this.http.request("GET", `${path}${join}per_page=${PAGE_SIZE}&page=${page}`, resource);
      const items = Array.isArray(body) ? (body as T[]) : [];
      all.push(...items);
      if (items.length < PAGE_SIZE) return all;
    }
    throw new GitHubApiError(0, resource, `more than ${MAX_PAGES * PAGE_SIZE} entries`, "gitlab");
  }
}

function permissionFor(level: number): string {
  if (level >= 50) return "admin";
  if (level >= 40) return "maintain";
  if (level >= 30) return "write";
  return level > 0 ? "read" : "none";
}

function statusState(status: CheckRunStatus | undefined, conclusion: CheckRunConclusion | undefined): string {
  if (status === "queued") return "pending";
  if (status === "in_progress") return "running";
  return conclusion === "failure" ? "failed" : "success";
}
