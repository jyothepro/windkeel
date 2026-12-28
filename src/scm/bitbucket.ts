import { createHash } from "node:crypto";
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

export const BITBUCKET_HOST = "bitbucket.org";
export const BITBUCKET_GIT_USERNAME = "x-token-auth";

const API_BASE = "https://api.bitbucket.org/2.0";
const PAGE_SIZE = 50;
const MAX_PAGES = 20;
const TREE_PAGE_SIZE = 100;
const MAX_TREE_PAGES = 50;
const TREE_DEPTH = 12;
const TEXT_LIMIT = 32_000;
const STATUS_KEY_LIMIT = 40;
const STATUS_DESCRIPTION_LIMIT = 250;
const FULL_SHA = /^[0-9a-f]{40}$/;
const TRUNCATED = "\n\n_Some detail was omitted to fit Bitbucket's comment limit. The full record is in the evidence package._";

export interface BitbucketClientOptions {
  readonly path: string;
  readonly tokens: StoredTokens;
  readonly fetch?: ScmFetch | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
  readonly now?: (() => number) | undefined;
}

interface RawEndpoint {
  branch?: { name?: string };
  commit?: { hash?: string } | null;
  repository?: { uuid?: string; full_name?: string } | null;
}

interface RawPullRequest {
  id?: number;
  title?: string;
  description?: string | null;
  state?: string;
  draft?: boolean;
  source?: RawEndpoint;
  destination?: RawEndpoint;
  links?: { html?: { href?: string } };
}

interface RawComment {
  id?: number;
  deleted?: boolean;
  content?: { raw?: string };
  links?: { html?: { href?: string } };
  user?: { nickname?: string };
}

interface RawBuildStatus {
  key?: string;
  name?: string;
  state?: string;
  description?: string | null;
  url?: string;
}

export interface BitbucketRepository {
  id: string;
  path: string;
  repository: Repository;
}

function toBitbucketMarkdown(body: string): string {
  const text = body
    .replace(/<!--\s*(.*?)\s*-->/g, "[//]: # ($1)\n")
    .replace(/<details>\s*<summary>(.*?)<\/summary>/g, "**$1**")
    .replace(/<\/details>\n?/g, "")
    .replace(/<\/?sub>/g, "");
  return text.length <= TEXT_LIMIT ? text : `${text.slice(0, TEXT_LIMIT - TRUNCATED.length)}${TRUNCATED}`;
}

function fromBitbucketMarkdown(body: string): string {
  return body.replace(/^\[\/\/\]: # \((.*)\)$/gm, "<!-- $1 -->");
}

export class BitbucketClient implements GitHubClient {
  readonly name = "bitbucket";
  private readonly http: ScmHttp;
  private readonly repo: string;
  private readonly commentPulls = new Map<number, number>();
  private readonly statuses = new Map<number, { sha: string; key: string; name: string; url: string }>();

  constructor(private readonly options: BitbucketClientOptions) {
    this.http = new ScmHttp({
      service: "bitbucket",
      baseUrl: API_BASE,
      token: options.tokens.api,
      fetch: options.fetch,
      sleep: options.sleep,
    });
    this.repo = `/repositories/${options.path.split("/").map(encodeURIComponent).join("/")}`;
  }

  async mintInstallationToken(input: MintInstallationTokenInput): Promise<InstallationToken> {
    return storedInstallationToken(input, this.options.tokens, BITBUCKET_GIT_USERNAME, this.options.now);
  }

  async getProject(): Promise<BitbucketRepository> {
    const { body, status } = await this.http.request("GET", this.repo, this.options.path);
    const raw = (body ?? {}) as { uuid?: string; full_name?: string; mainbranch?: { name?: string } | null; parent?: unknown };
    if (!raw.uuid || !raw.full_name) {
      throw new GitHubApiError(status, this.options.path, "the repository record carried no uuid or name", "bitbucket");
    }
    if (!raw.mainbranch?.name) {
      throw new GitHubApiError(status, this.options.path, "the repository has no main branch yet", "bitbucket");
    }
    const [workspace, name] = raw.full_name.split("/") as [string, string];
    return {
      id: raw.uuid,
      path: raw.full_name,
      repository: {
        owner: `${BITBUCKET_HOST}/${workspace}`,
        name,
        defaultBranch: raw.mainbranch.name,
        cloneUrl: `https://${BITBUCKET_HOST}/${raw.full_name}.git`,
        htmlUrl: `https://${BITBUCKET_HOST}/${raw.full_name}`,
        fork: raw.parent !== undefined && raw.parent !== null,
        permissions: { metadata: "read", contents: "write", pull_requests: "write", checks: "write" },
      },
    };
  }

  async getRepository(_repository: RepositoryRef): Promise<Repository> {
    return (await this.getProject()).repository;
  }

  async getCollaboratorPermission(_repository: RepositoryRef, username: string): Promise<CollaboratorPermission> {
    throw new NotFoundError(`the permission of ${username} on ${this.options.path}`, "bitbucket");
  }

  async getIssue(_repository: RepositoryRef, issueNumber: number): Promise<Issue> {
    throw new NotFoundError(`${this.options.path}#${issueNumber} (Bitbucket Cloud has no issues)`, "bitbucket");
  }

  async createIssueComment(
    _repository: RepositoryRef,
    issueNumber: number,
    body: string,
    target: CommentTarget = "issue",
  ): Promise<IssueComment> {
    this.assertPullRequest(issueNumber, target);
    const response = await this.http.request("POST", `${this.repo}/pullrequests/${issueNumber}/comments`, this.commentsOf(issueNumber), {
      content: { raw: toBitbucketMarkdown(body) },
    });
    return this.comment(response.body as RawComment, issueNumber);
  }

  async updateIssueComment(_repository: RepositoryRef, commentId: number, body: string): Promise<IssueComment> {
    const pull = this.commentPulls.get(commentId);
    if (pull === undefined) throw new NotFoundError(`comment ${commentId} on ${this.options.path}`, "bitbucket");
    const response = await this.http.request(
      "PUT",
      `${this.repo}/pullrequests/${pull}/comments/${commentId}`,
      this.commentsOf(pull),
      { content: { raw: toBitbucketMarkdown(body) } },
    );
    return this.comment(response.body as RawComment, pull);
  }

  async listIssueComments(
    _repository: RepositoryRef,
    issueNumber: number,
    target: CommentTarget = "issue",
  ): Promise<IssueComment[]> {
    this.assertPullRequest(issueNumber, target);
    const raw = await this.pages<RawComment>(`${this.repo}/pullrequests/${issueNumber}/comments`, this.commentsOf(issueNumber));
    return raw.filter((c) => c.deleted !== true).map((c) => this.comment(c, issueNumber));
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    assertSameRepositoryHead(input.headRef);
    const { body } = await this.http.request("POST", `${this.repo}/pullrequests`, `${this.options.path} pull requests`, {
      title: input.title,
      description: toBitbucketMarkdown(input.body),
      source: { branch: { name: input.headRef } },
      destination: { branch: { name: input.baseRef } },
      draft: true,
    });
    return this.pullRequest(body as RawPullRequest);
  }

  async getPullRequest(_repository: RepositoryRef, pullNumber: number): Promise<PullRequest> {
    const { body } = await this.http.request("GET", `${this.repo}/pullrequests/${pullNumber}`, `${this.options.path} pull request ${pullNumber}`);
    return this.pullRequest((body ?? {}));
  }

  async getBranchHead(_repository: RepositoryRef, branch: string): Promise<string | null> {
    const found = await this.pages<{ name?: string; target?: { hash?: string } }>(
      `${this.repo}/refs/branches?q=${encodeURIComponent(`name = ${quoted(branch)}`)}`,
      `${this.options.path} branch ${branch}`,
    );
    return found.find((ref) => ref.name === branch)?.target?.hash ?? null;
  }

  async listFiles(repository: RepositoryRef, ref: string): Promise<RepositoryListing> {
    const resource = `${this.options.path}@${ref} files`;
    const commit = await this.getBranchHead(repository, ref);
    if (!commit) throw new NotFoundError(resource, "bitbucket");
    const paths: string[] = [];
    let next: string | undefined = `${this.repo}/src/${commit}/?max_depth=${TREE_DEPTH}&pagelen=${TREE_PAGE_SIZE}`;
    let truncated = false;
    for (let page = 0; next && page < MAX_TREE_PAGES; page += 1) {
      const { body } = await this.http.request("GET", next, resource);
      const { values, next: following } = (body ?? {}) as { values?: Array<{ path?: unknown; type?: unknown }>; next?: string };
      for (const entry of values ?? []) {
        if (typeof entry.path !== "string") continue;
        if (entry.type !== "commit_directory") paths.push(entry.path);
        else if (entry.path.split("/").filter(Boolean).length >= TREE_DEPTH) truncated = true;
      }
      next = following;
    }
    return { paths, truncated: truncated || next !== undefined };
  }

  async listPullRequests(input: ListPullRequestsInput): Promise<PullRequest[]> {
    const state = input.state ?? "open";
    const clauses = ["(draft = true OR draft = false)"];
    if (state === "open") clauses.push('state = "OPEN"');
    if (state === "closed") clauses.push('state != "OPEN"');
    if (input.headRef) clauses.push(`source.branch.name = ${quoted(input.headRef)}`);
    const raw = await this.pages<RawPullRequest>(
      `${this.repo}/pullrequests?q=${encodeURIComponent(clauses.join(" AND "))}`,
      `${this.options.path} pull requests`,
    );
    const own = raw.filter((pull) => pull.source?.repository?.uuid === pull.destination?.repository?.uuid);
    return Promise.all(own.map((pull) => this.pullRequest(pull)));
  }

  async listPullRequestCommits(_repository: RepositoryRef, pullNumber: number): Promise<PullRequestCommit[]> {
    const raw = await this.pages<{ hash?: string; date?: string; author?: { raw?: string }; parents?: unknown[] }>(
      `${this.repo}/pullrequests/${pullNumber}/commits`,
      `${this.options.path} pull request ${pullNumber} commits`,
    );
    return raw.reverse().map((commit) => ({
      sha: commit.hash ?? "",
      authorEmail: /<([^<>]*)>\s*$/.exec(commit.author?.raw ?? "")?.[1] ?? "",
      authorLogin: null,
      authoredAt: commit.date ?? "",
      parentCount: commit.parents?.length ?? 0,
    }));
  }

  async createCheckRun(input: CreateCheckRunInput): Promise<CheckRun> {
    return this.postStatus(input.headSha, statusKey(input.name), input.name, input);
  }

  async updateCheckRun(input: UpdateCheckRunInput): Promise<CheckRun> {
    const known = this.statuses.get(input.checkRunId);
    if (!known) throw new NotFoundError(`build status ${input.checkRunId} on ${this.options.path}`, "bitbucket");
    return this.postStatus(known.sha, known.key, known.name, { ...input, detailsUrl: input.detailsUrl ?? known.url });
  }

  async listCheckRuns(_repository: RepositoryRef, headSha: string): Promise<CheckRun[]> {
    const raw = await this.pages<RawBuildStatus>(`${this.repo}/commit/${headSha}/statuses`, `${this.options.path}@${headSha} statuses`);
    return raw.map((status) => this.checkRun(status, headSha, null));
  }

  refuse(operation: ForbiddenOperation): never {
    throw new RefusedOperationError(operation);
  }

  private async postStatus(
    sha: string,
    key: string,
    name: string,
    input: { status?: CheckRunStatus; conclusion?: CheckRunConclusion; detailsUrl?: string; output?: CheckRunOutput },
  ): Promise<CheckRun> {
    const { body } = await this.http.request("POST", `${this.repo}/commit/${sha}/statuses/build`, `${this.options.path}@${sha} status`, {
      key,
      name,
      state: buildState(input.status, input.conclusion),
      url: input.detailsUrl ?? `https://${BITBUCKET_HOST}/${this.options.path}/commits/${sha}`,
      ...(input.output ? { description: input.output.title.slice(0, STATUS_DESCRIPTION_LIMIT) } : {}),
    });
    return this.checkRun(body as RawBuildStatus, sha, input.output ?? null);
  }

  private checkRun(raw: RawBuildStatus, sha: string, output: CheckRunOutput | null): CheckRun {
    const key = raw.key ?? "";
    const name = raw.name ?? key;
    const id = createHash("sha256").update(`${sha}:${key}`).digest().readUIntBE(0, 6);
    this.statuses.set(id, { sha, key, name, url: raw.url ?? "" });
    const done = raw.state === "SUCCESSFUL" || raw.state === "FAILED";
    return {
      id,
      name,
      headSha: sha,
      status: done ? "completed" : "in_progress",
      conclusion: raw.state === "SUCCESSFUL" ? "success" : raw.state === "FAILED" ? "failure" : null,
      detailsUrl: raw.url ?? null,
      output: output ?? (raw.description ? { title: raw.description, summary: "" } : null),
    };
  }

  private async pullRequest(raw: RawPullRequest): Promise<PullRequest> {
    const number = raw.id ?? 0;
    return {
      number,
      title: raw.title ?? "",
      body: fromBitbucketMarkdown(raw.description ?? ""),
      state: raw.state === "OPEN" ? "open" : "closed",
      draft: raw.draft === true,
      headRef: raw.source?.branch?.name ?? "",
      headSha: await this.fullSha(raw.source?.commit?.hash ?? ""),
      baseRef: raw.destination?.branch?.name ?? "",
      htmlUrl: raw.links?.html?.href ?? `https://${BITBUCKET_HOST}/${this.options.path}/pull-requests/${number}`,
      merged: raw.state === "MERGED",
    };
  }

  private async fullSha(hash: string): Promise<string> {
    if (hash === "" || FULL_SHA.test(hash)) return hash;
    const { body } = await this.http.request("GET", `${this.repo}/commit/${encodeURIComponent(hash)}`, `${this.options.path}@${hash}`);
    return (body as { hash?: string } | undefined)?.hash ?? hash;
  }

  private comment(raw: RawComment, pullNumber: number): IssueComment {
    const id = raw?.id ?? 0;
    this.commentPulls.set(id, pullNumber);
    return {
      id,
      body: fromBitbucketMarkdown(raw?.content?.raw ?? ""),
      htmlUrl: raw?.links?.html?.href ?? "",
      authorLogin: raw?.user?.nickname ?? "",
    };
  }

  private commentsOf(pullNumber: number): string {
    return `${this.options.path} pull request ${pullNumber} comments`;
  }

  private assertPullRequest(issueNumber: number, target: CommentTarget): void {
    if (target === "pull_request") return;
    throw new NotFoundError(`${this.options.path}#${issueNumber} (Bitbucket Cloud has no issues)`, "bitbucket");
  }

  private async pages<T>(path: string, resource: string): Promise<T[]> {
    const all: T[] = [];
    let next: string | undefined = `${path}${path.includes("?") ? "&" : "?"}pagelen=${PAGE_SIZE}`;
    for (let page = 0; next && page < MAX_PAGES; page += 1) {
      const { body } = await this.http.request("GET", next, resource);
      const { values, next: following } = (body ?? {}) as { values?: T[]; next?: string };
      all.push(...(values ?? []));
      next = following;
    }
    if (next) throw new GitHubApiError(0, resource, `more than ${MAX_PAGES} pages`, "bitbucket");
    return all;
  }
}

function quoted(value: string): string {
  return `"${value.replace(/[\\"]/g, "\\$&")}"`;
}

function statusKey(name: string): string {
  if (name.length <= STATUS_KEY_LIMIT) return name;
  return createHash("sha256").update(name).digest("hex").slice(0, STATUS_KEY_LIMIT);
}

function buildState(status: CheckRunStatus | undefined, conclusion: CheckRunConclusion | undefined): string {
  if (status === "queued" || status === "in_progress") return "INPROGRESS";
  return conclusion === "failure" ? "FAILED" : "SUCCESSFUL";
}
