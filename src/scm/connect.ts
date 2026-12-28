import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { Queryable } from "../factory/db/transaction.js";
import type { Repository } from "../github/client.js";
import { sealSecretV2 } from "../factory/secret-box.js";
import { upsertRepositoryRow } from "../factory/stores/repository-store.js";
import { isUuid } from "../factory/tenancy.js";
import { clearRepositoryIntake, lockRepositoryRow, upsertGrant } from "../factory/tenancy/stores/grant-store.js";
import { BITBUCKET_HOST, BitbucketClient } from "./bitbucket.js";
import {
  deleteConnectionRow,
  deleteRepositoryGrants,
  repositoryGrantedOutsideAccount,
  selectConnectionById,
  selectConnectionIdForRepository,
  selectOrganizationConnectionRows,
  upsertConnectionRow,
} from "./connection-store.js";
import {
  gitUsernameFor,
  toConnection,
  tokenContext,
  type HostedProvider,
  type ScmConnection,
  type TokenRole,
} from "./connections.js";
import { GitLabClient } from "./gitlab.js";
import { gitServiceAllowed, type ScmFetch } from "./http.js";
import type { StoredTokens } from "./stored-token.js";

export class ScmConnectionError extends Error {
  constructor(
    message: string,
    readonly status: 400 | 409 | 422 | 502 = 422,
    readonly code = "invalid_repository_connection",
  ) {
    super(message);
    this.name = "ScmConnectionError";
  }
}

const GITLAB_HOSTS_ENV = "WINDKEEL_GITLAB_HOSTS";
const HOST_SHAPE = /^[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const TOKEN_SHAPE = /^[\x21-\x7e]{8,512}$/;
const PATH_SEGMENT = /^[A-Za-z0-9_.-]+$/;

export function gitlabHosts(env: Record<string, string | undefined> = process.env): string[] {
  const extra = (env[GITLAB_HOSTS_ENV] ?? "")
    .split(",")
    .map((host) => host.trim().toLowerCase())
    .filter((host) => HOST_SHAPE.test(host) && host !== BITBUCKET_HOST && host !== "github.com");
  return [...new Set(["gitlab.com", ...extra])];
}

export interface RepositoryAddress {
  provider: HostedProvider;
  host: string;
  path: string;
}

export function parseRepositoryAddress(raw: unknown, allowedGitlabHosts: readonly string[]): RepositoryAddress {
  if (typeof raw !== "string" || raw.trim() === "") throw new ScmConnectionError("url is required", 400);
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ScmConnectionError("url must be the repository's https address, such as https://gitlab.com/group/project", 400);
  }
  if (url.protocol !== "https:" || url.username || url.password) {
    throw new ScmConnectionError("url must be a plain https address with no credentials in it", 400);
  }
  const host = url.host.toLowerCase();
  if (host === "github.com") {
    throw new ScmConnectionError("GitHub repositories connect through the GitHub App, not with tokens", 400);
  }
  if (host !== BITBUCKET_HOST && !allowedGitlabHosts.includes(host)) {
    throw new ScmConnectionError(
      `${host} is not a host this deployment allows; an operator can add a self-managed GitLab to ${GITLAB_HOSTS_ENV}`,
      422,
      "scm_host_not_allowed",
    );
  }
  const segments = url.pathname.split("/-/")[0]!.replace(/\/+$/, "").replace(/\.git$/, "").split("/").filter(Boolean);
  const valid = segments.length >= 2 && segments.every((s) => PATH_SEGMENT.test(s) && s !== "." && s !== "..");
  if (!valid || (host === BITBUCKET_HOST && segments.length !== 2)) {
    throw new ScmConnectionError("url must name one repository, such as https://gitlab.com/group/project", 400);
  }
  return { provider: host === BITBUCKET_HOST ? "bitbucket" : "gitlab", host, path: segments.join("/") };
}

export function parseTokens(input: { apiToken?: unknown; pushToken?: unknown; readToken?: unknown }): StoredTokens {
  const read = (value: unknown, name: string): string => {
    const token = typeof value === "string" ? value.trim() : "";
    if (!TOKEN_SHAPE.test(token)) throw new ScmConnectionError(`${name} is required and must be a token`, 400);
    return token;
  };
  return {
    api: read(input.apiToken, "apiToken"),
    push: read(input.pushToken, "pushToken"),
    read: read(input.readToken, "readToken"),
  };
}

export interface CheckedRepository {
  address: RepositoryAddress;
  tokens: StoredTokens;
  externalId: string;
  repository: Repository;
}

export async function checkRepositoryAccess(
  address: RepositoryAddress,
  tokens: StoredTokens,
  options: { fetch?: ScmFetch | undefined } = {},
): Promise<CheckedRepository> {
  const { fetch } = options;
  const client =
    address.provider === "bitbucket"
      ? new BitbucketClient({ path: address.path, tokens, fetch })
      : new GitLabClient({ host: address.host, path: address.path, tokens, fetch });
  let project;
  try {
    project = await client.getProject();
    await client.listPullRequests({ repository: project.repository, headRef: "windkeel/connection-check" });
  } catch (error) {
    throw refusal("the API token could not read the repository and its pull requests", error);
  }
  if (project.repository.fork) {
    throw new ScmConnectionError("that repository is a fork, and Windkeel does not work on forks (ADR-0009 §6)");
  }
  const { cloneUrl } = project.repository;
  const username = gitUsernameFor(address.provider);
  const allowed = async (token: string, service: "git-upload-pack" | "git-receive-pack"): Promise<boolean> => {
    try {
      return await gitServiceAllowed({ cloneUrl, username, token, service, fetch });
    } catch (error) {
      throw refusal("the repository's git endpoint could not be checked", error);
    }
  };
  const [pushes, reads, readPushes] = await Promise.all([
    allowed(tokens.push, "git-receive-pack"),
    allowed(tokens.read, "git-upload-pack"),
    allowed(tokens.read, "git-receive-pack"),
  ]);
  if (!pushes) throw new ScmConnectionError("the push token cannot push to the repository");
  if (!reads) throw new ScmConnectionError("the read token cannot read the repository");
  if (readPushes) {
    throw new ScmConnectionError(
      "the read token can also push; the verifier holds it, so it must be read-only",
      422,
      "read_token_can_push",
    );
  }
  return { address: { ...address, path: project.path }, tokens, externalId: project.id, repository: project.repository };
}

function refusal(what: string, error: unknown): ScmConnectionError {
  if (error instanceof ScmConnectionError) return error;
  const name = error instanceof Error ? error.name : "";
  const refused = name === "PermissionDeniedError" || name === "NotFoundError";
  const detail = error instanceof Error ? error.message : String(error);
  return new ScmConnectionError(`${what}: ${detail}`, refused ? 422 : 502, refused ? undefined : "scm_unavailable");
}

export async function saveScmConnection(
  db: Queryable,
  input: {
    organizationId: string;
    createdByPrincipalId: string;
    publicKey: string;
    intake: boolean;
    checked: CheckedRepository;
  },
): Promise<ScmConnection> {
  const { checked, organizationId } = input;
  const row = await upsertRepositoryRow(db, {
    githubInstallationId: null,
    owner: checked.repository.owner,
    name: checked.repository.name,
    defaultBranch: checked.repository.defaultBranch,
    cloneUrl: checked.repository.cloneUrl,
  });
  const repositoryId = row["id"] as string;
  await lockRepositoryRow(db, repositoryId);
  const existing = await selectConnectionIdForRepository(db, repositoryId);
  const elsewhere = await repositoryGrantedOutsideAccount(db, repositoryId, organizationId);
  if ((existing && existing.organizationId !== organizationId) || elsewhere) {
    throw new ScmConnectionError("another organization already connected that repository", 409, "repository_claimed");
  }
  const id = existing?.id ?? randomUUID();
  const seal = (role: TokenRole) => sealSecretV2(input.publicKey, tokenContext(id, repositoryId, role), checked.tokens[role]);
  const [api, push, read] = [seal("api"), seal("push"), seal("read")];
  await upsertConnectionRow(db, {
    id,
    organizationId,
    repositoryId,
    provider: checked.address.provider,
    host: checked.address.host,
    externalId: checked.externalId,
    sealed: { api: api.sealed, push: push.sealed, read: read.sealed },
    last4: { api: last4(checked.tokens.api), push: last4(checked.tokens.push), read: last4(checked.tokens.read) },
    keypairId: api.keypairId,
    createdByPrincipalId: input.createdByPrincipalId,
  });
  if (input.intake) await clearRepositoryIntake(db, repositoryId);
  await upsertGrant(db, { organizationId, repositoryId, intake: input.intake, createdByPrincipalId: input.createdByPrincipalId });
  return (await getScmConnection(db, id))!;
}

function last4(token: string): string {
  return token.slice(-4);
}

export async function getScmConnection(db: Pick<Pool, "query">, id: string): Promise<ScmConnection | null> {
  if (!isUuid(id)) return null;
  const row = await selectConnectionById(db, id);
  return row ? toConnection(row) : null;
}

export async function listScmConnections(db: Queryable, organizationId: string): Promise<ScmConnection[]> {
  return (await selectOrganizationConnectionRows(db, organizationId)).map(toConnection);
}

export async function deleteScmConnection(
  db: Queryable,
  organizationId: string,
  connectionId: string,
): Promise<{ repositoryId: string } | null> {
  if (!isUuid(connectionId)) return null;
  const removed = await deleteConnectionRow(db, organizationId, connectionId);
  if (removed) await deleteRepositoryGrants(db, removed.repositoryId);
  return removed;
}
