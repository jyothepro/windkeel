import { scmProviderOf } from "@windkeel/api-contract";
import type { Pool } from "pg";
import type { PushTokenIssuer } from "../factory/human-push.js";
import {
  type CheckRun,
  type CollaboratorPermission,
  type CommentTarget,
  type CreateCheckRunInput,
  type CreatePullRequestInput,
  type ForbiddenOperation,
  type GitHubClient,
  type InstallationToken,
  type Issue,
  type IssueComment,
  type ListPullRequestsInput,
  type MintInstallationTokenInput,
  PermissionDeniedError,
  type PullRequest,
  type PullRequestCommit,
  type Repository,
  type RepositoryListing,
  type RepositoryRef,
  type UpdateCheckRunInput,
  repositoryPath,
} from "../github/client.js";
import { BitbucketClient } from "./bitbucket.js";
import { gitUsernameFor, openScmConnection, type OpenedConnection } from "./connections.js";
import { GitLabClient } from "./gitlab.js";
import type { ScmFetch } from "./http.js";

export interface RoutedScmOptions {
  readonly pool: Pool;
  readonly github: GitHubClient;
  readonly privateKeys: () => readonly string[];
  readonly fetch?: ScmFetch | undefined;
}

function clientForConnection({ connection, tokens }: OpenedConnection, fetch?: ScmFetch): GitHubClient {
  const path = connection.fullName.slice(connection.host.length + 1);
  return connection.provider === "bitbucket"
    ? new BitbucketClient({ path, tokens, fetch })
    : new GitLabClient({ host: connection.host, path, projectId: connection.externalId, tokens, fetch });
}

export class RoutedScmClient implements GitHubClient {
  readonly name = "routed";
  private readonly clients = new Map<string, { version: string; client: GitHubClient }>();

  constructor(private readonly options: RoutedScmOptions) {}

  private async for(repository: RepositoryRef): Promise<GitHubClient> {
    if (scmProviderOf(repository) === "github") return this.options.github;
    const fullName = repositoryPath(repository);
    const opened = await openScmConnection(this.options.pool, this.options.privateKeys(), { fullName });
    if (!opened) {
      this.clients.delete(fullName);
      throw new PermissionDeniedError(`${fullName}: the repository is no longer connected`, undefined, "windkeel");
    }
    const version = `${opened.connection.id}:${opened.connection.updatedAt.getTime()}`;
    const cached = this.clients.get(fullName);
    if (cached?.version === version) return cached.client;
    const client = clientForConnection(opened, this.options.fetch);
    this.clients.set(fullName, { version, client });
    return client;
  }

  async mintInstallationToken(input: MintInstallationTokenInput): Promise<InstallationToken> {
    return (await this.for(input.repository)).mintInstallationToken(input);
  }

  async getRepository(repository: RepositoryRef): Promise<Repository> {
    return (await this.for(repository)).getRepository(repository);
  }

  async getCollaboratorPermission(repository: RepositoryRef, username: string): Promise<CollaboratorPermission> {
    return (await this.for(repository)).getCollaboratorPermission(repository, username);
  }

  async getIssue(repository: RepositoryRef, issueNumber: number): Promise<Issue> {
    return (await this.for(repository)).getIssue(repository, issueNumber);
  }

  async createIssueComment(
    repository: RepositoryRef,
    issueNumber: number,
    body: string,
    target?: CommentTarget,
  ): Promise<IssueComment> {
    return (await this.for(repository)).createIssueComment(repository, issueNumber, body, target);
  }

  async updateIssueComment(repository: RepositoryRef, commentId: number, body: string): Promise<IssueComment> {
    return (await this.for(repository)).updateIssueComment(repository, commentId, body);
  }

  async listIssueComments(repository: RepositoryRef, issueNumber: number, target?: CommentTarget): Promise<IssueComment[]> {
    return (await this.for(repository)).listIssueComments(repository, issueNumber, target);
  }

  async createPullRequest(input: CreatePullRequestInput): Promise<PullRequest> {
    return (await this.for(input.repository)).createPullRequest(input);
  }

  async getPullRequest(repository: RepositoryRef, pullNumber: number): Promise<PullRequest> {
    return (await this.for(repository)).getPullRequest(repository, pullNumber);
  }

  async getBranchHead(repository: RepositoryRef, branch: string): Promise<string | null> {
    return (await this.for(repository)).getBranchHead(repository, branch);
  }

  async listFiles(repository: RepositoryRef, ref: string): Promise<RepositoryListing> {
    return (await this.for(repository)).listFiles(repository, ref);
  }

  async listPullRequests(input: ListPullRequestsInput): Promise<PullRequest[]> {
    return (await this.for(input.repository)).listPullRequests(input);
  }

  async listPullRequestCommits(repository: RepositoryRef, pullNumber: number): Promise<PullRequestCommit[]> {
    return (await this.for(repository)).listPullRequestCommits(repository, pullNumber);
  }

  async createCheckRun(input: CreateCheckRunInput): Promise<CheckRun> {
    return (await this.for(input.repository)).createCheckRun(input);
  }

  async updateCheckRun(input: UpdateCheckRunInput): Promise<CheckRun> {
    return (await this.for(input.repository)).updateCheckRun(input);
  }

  async listCheckRuns(repository: RepositoryRef, headSha: string): Promise<CheckRun[]> {
    return (await this.for(repository)).listCheckRuns(repository, headSha);
  }

  refuse(operation: ForbiddenOperation): never {
    return this.options.github.refuse(operation);
  }
}

export function routedPushTokenIssuer(options: Omit<RoutedScmOptions, "github">, github: PushTokenIssuer): PushTokenIssuer {
  const stored = new WeakSet<object>();
  return {
    async mint(input) {
      const opened = await openScmConnection(options.pool, options.privateKeys(), { cloneUrl: input.repositoryUrl });
      if (!opened) return github.mint(input);
      const token = {
        username: gitUsernameFor(opened.connection.provider),
        token: opened.tokens.push,
        expiresAt: new Date(Date.now() + 60 * 60 * 1000).toISOString(),
      };
      stored.add(token);
      return token;
    },
    async revoke(token) {
      if (stored.has(token)) return;
      await github.revoke(token);
    },
  };
}
