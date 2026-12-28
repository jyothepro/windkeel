import { splitFullName } from "@windkeel/api-contract";
import type { Queryable } from "../factory/db/transaction.js";
import { openSecret } from "../factory/secret-box.js";
import { isUuid } from "../factory/tenancy.js";
import { BITBUCKET_GIT_USERNAME } from "./bitbucket.js";
import { selectConnectionByCloneUrl, selectConnectionById, selectConnectionByRepository } from "./connection-store.js";
import { GITLAB_GIT_USERNAME } from "./gitlab.js";
import type { StoredTokens } from "./stored-token.js";

export type HostedProvider = "gitlab" | "bitbucket";

export interface ScmConnection {
  id: string;
  organizationId: string;
  repositoryId: string;
  provider: HostedProvider;
  host: string;
  externalId: string;
  fullName: string;
  cloneUrl: string;
  last4: { api: string; push: string; read: string };
  createdAt: Date;
  updatedAt: Date;
}

export function gitUsernameFor(provider: HostedProvider): string {
  return provider === "bitbucket" ? BITBUCKET_GIT_USERNAME : GITLAB_GIT_USERNAME;
}

export type TokenRole = keyof StoredTokens;

export function tokenContext(connectionId: string, repositoryId: string, role: TokenRole): string {
  return `scm_connection:${connectionId}:${repositoryId}:${role}`;
}

export function toConnection(row: Record<string, unknown>): ScmConnection {
  return {
    id: row["id"] as string,
    organizationId: row["organization_id"] as string,
    repositoryId: row["repository_id"] as string,
    provider: row["provider"] as HostedProvider,
    host: row["host"] as string,
    externalId: row["external_id"] as string,
    fullName: `${row["owner"] as string}/${row["name"] as string}`,
    cloneUrl: row["clone_url"] as string,
    last4: { api: row["api_last4"] as string, push: row["push_last4"] as string, read: row["read_last4"] as string },
    createdAt: row["created_at"] as Date,
    updatedAt: row["updated_at"] as Date,
  };
}

export interface OpenedConnection {
  connection: ScmConnection;
  tokens: StoredTokens;
}

export type ConnectionLookup = { fullName: string } | { cloneUrl: string } | { id: string };

export async function openScmConnection(
  db: Queryable,
  privateKeys: readonly string[],
  lookup: ConnectionLookup,
): Promise<OpenedConnection | null> {
  const row = await rowFor(db, lookup);
  if (!row) return null;
  const connection = toConnection(row);
  const open = (role: TokenRole): string =>
    openSecret(privateKeys, tokenContext(connection.id, connection.repositoryId, role), row[`sealed_${role}_token`] as string);
  return { connection, tokens: { api: open("api"), push: open("push"), read: open("read") } };
}

async function rowFor(db: Queryable, lookup: ConnectionLookup): Promise<Record<string, unknown> | undefined> {
  if ("id" in lookup) return isUuid(lookup.id) ? selectConnectionById(db, lookup.id) : undefined;
  if ("cloneUrl" in lookup) return selectConnectionByCloneUrl(db, lookup.cloneUrl);
  const split = splitFullName(lookup.fullName);
  return split ? selectConnectionByRepository(db, split.owner, split.name) : undefined;
}
