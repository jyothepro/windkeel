import { createHash, randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Pool, PoolClient } from "pg";
import { PROVIDERS } from "@windkeel/verification/providers/catalog.js";
import type { WorkerMcpServer } from "../worker/mcp.js";
import { assertSafeBaseUrl, parseBaseUrl, type EndpointGuardOptions } from "./model-endpoint-guard.js";
import { keypairIdOf, openSecret, publicKeyFromPrivate, sealSecretV2 } from "./secret-box.js";
import {
  deleteMcpServerRow,
  freezeRunMcpServersRow,
  insertMcpServerRow,
  organizationGrantsRepository,
  lockOrganizationMcpServers,
  selectEnabledMcpServerRows,
  selectMcpServerRow,
  selectMcpServerRows,
  selectRunMcpServers,
  selectSealedMcpValue,
  updateMcpServerCredentialRow,
  updateMcpServerEnabledRow,
  type SealedMcpCredential,
} from "./stores/mcp-server-store.js";

type Db = Pool | PoolClient;

const MAX_MCP_SERVERS = 20;

export interface McpServer {
  id: string;
  organizationId: string;
  repositoryId: string | null;
  name: string;
  url: string;
  authHeader: string | null;
  keypairId: string | null;
  last4: string | null;
  enabled: boolean;
  createdByPrincipalId: string | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface RunMcpServer {
  id: string;
  name: string;
  url: string;
}

export interface UnavailableMcpServer {
  server: string;
  reason: string;
}

export interface MakerMcpServers {
  servers: WorkerMcpServer[];
  unavailable: UnavailableMcpServer[];
}

export class McpServerError extends Error {
  override readonly name = "McpServerError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new McpServerError(400, "invalid_mcp_server", message);

const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NAME_SHAPE = /^[a-z][a-z0-9-]{0,31}$/;
const RESERVED_NAME = /^(claude|codex|anthropic|openai|windkeel)(-|$)|^(workspace|ide|computer-use)$/;
const HEADER_SHAPE = /^[A-Za-z][A-Za-z0-9-]{0,63}$/;
const RESERVED_HEADER =
  /^(host|accept|cookie|connection|upgrade|te|trailer|keep-alive|expect|origin|last-event-id|(content|transfer|proxy|mcp|sec|vercel)-.*)$/i;
const PATH_SHAPE = /^\/[A-Za-z0-9/._~@:+-]*$/;
const TOKEN_SHAPE = /^[\x21-\x7e]+$/;
const SCHEMED_SHAPE = /^[A-Za-z][A-Za-z0-9-]* [\x21-\x7e]+$/;
const MIN_TOKEN_LENGTH = 8;
const MAX_TOKEN_LENGTH = 4096;

const FACTORY_HOSTS: ReadonlySet<string> = new Set([
  "github.com",
  "api.github.com",
  ...Object.values(PROVIDERS).flatMap((provider) => (provider.egressHost ? [provider.egressHost] : [])),
]);

function checkedName(value: string): string {
  if (!NAME_SHAPE.test(value)) {
    throw invalid("name must be 1-32 lower-case letters, digits and '-', starting with a letter");
  }
  if (RESERVED_NAME.test(value)) throw invalid(`"${value}" is a name the agent keeps for itself; choose another`);
  return value;
}

async function checkedUrl(raw: string, guard: EndpointGuardOptions | undefined): Promise<string> {
  let url: URL;
  try {
    await assertSafeBaseUrl(raw, guard);
    url = new URL(raw.trim());
  } catch (err) {
    if (err instanceof Error && err.name === "UnsafeEndpointError") {
      throw new McpServerError(400, "unsafe_mcp_url", err.message.replace("base URL", "server URL"));
    }
    throw err;
  }
  if (FACTORY_HOSTS.has(url.hostname)) {
    throw new McpServerError(400, "unsafe_mcp_url", `${url.hostname} is a host Windkeel itself uses, so it cannot be an MCP server`);
  }
  if (url.port !== "" && url.protocol === "https:") {
    throw new McpServerError(400, "unsafe_mcp_url", "the server URL must use the standard https port");
  }
  if (url.hostname.endsWith(".") || (url.protocol === "https:" && isIP(url.hostname.replace(/^\[|\]$/g, "")) !== 0)) {
    throw new McpServerError(400, "unsafe_mcp_url", "the server URL must name its host, not an IP address or a name ending in a dot");
  }
  if (!PATH_SHAPE.test(url.pathname)) {
    throw new McpServerError(400, "unsafe_mcp_url", "the server URL's path has characters Windkeel cannot match exactly");
  }
  return url.toString();
}

function checkedHeader(value: string | null): string {
  const header = value ?? "Authorization";
  if (!HEADER_SHAPE.test(header) || RESERVED_HEADER.test(header)) {
    throw invalid(`"${header.slice(0, 64)}" is not a header a token can be sent in; use Authorization or one like X-Api-Key`);
  }
  return header;
}

function checkedToken(token: string, header: string): string {
  if (token.length < MIN_TOKEN_LENGTH || token.length > MAX_TOKEN_LENGTH) {
    throw invalid(`the token must be ${MIN_TOKEN_LENGTH}-${MAX_TOKEN_LENGTH} characters`);
  }
  const schemed = header.toLowerCase() === "authorization" && SCHEMED_SHAPE.test(token);
  if (!TOKEN_SHAPE.test(token) && !schemed) {
    throw invalid("the token must not contain spaces or control characters, apart from one scheme such as \"Basic \" in Authorization");
  }
  return token;
}

function sealContext(organizationId: string, serverId: string, url: string): string {
  const endpoint = createHash("sha256").update(url).digest("hex").slice(0, 32);
  return `mcp_server:${organizationId}:${serverId}:${endpoint}`;
}

function seal(input: {
  publicKey: string | undefined;
  organizationId: string;
  serverId: string;
  url: string;
  token: string;
  header: string | null;
}): SealedMcpCredential {
  const header = checkedHeader(input.header);
  const token = checkedToken(input.token, header);
  if (!input.publicKey) {
    throw new McpServerError(
      503,
      "secrets_disabled",
      "WINDKEEL_SECRET_PUBLIC_KEY is not set, so this deployment cannot seal an MCP server's token",
    );
  }
  const { sealed, keypairId } = sealSecretV2(input.publicKey, sealContext(input.organizationId, input.serverId, input.url), token);
  return { header, sealed, keypairId, last4: token.slice(-4) };
}

function requiredText(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim() === "") throw invalid(`${field} is required`);
  return value.trim();
}

function optionalText(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string") throw invalid(`${field} must be text`);
  return value.trim() === "" ? null : value.trim();
}

async function checkedRepository(db: Db, organizationId: string, value: unknown): Promise<string | null> {
  const repositoryId = optionalText(value, "repositoryId");
  if (repositoryId === null) return null;
  if (!UUID_SHAPE.test(repositoryId) || !(await organizationGrantsRepository(db, organizationId, repositoryId))) {
    throw new McpServerError(422, "repository_not_granted", "repositoryId is not a repository granted to this organization");
  }
  return repositoryId;
}

export interface CreateMcpServerInput {
  organizationId: string;
  name: unknown;
  url: unknown;
  repositoryId?: unknown;
  token?: unknown;
  authHeader?: unknown;
  publicKey?: string | undefined;
  createdByPrincipalId?: string | null;
  endpoint?: EndpointGuardOptions | undefined;
}

export async function createMcpServer(db: Db, input: CreateMcpServerInput): Promise<McpServer> {
  const name = checkedName(requiredText(input.name, "name"));
  const url = await checkedUrl(requiredText(input.url, "url"), input.endpoint);
  const repositoryId = await checkedRepository(db, input.organizationId, input.repositoryId);
  const token = optionalText(input.token, "token");
  const authHeader = optionalText(input.authHeader, "authHeader");
  if (token === null && authHeader !== null) throw invalid("a header was given without a token to send in it");
  const id = randomUUID();
  const credential =
    token === null
      ? null
      : seal({ publicKey: input.publicKey, organizationId: input.organizationId, serverId: id, url, token, header: authHeader });
  if ((await lockOrganizationMcpServers(db, input.organizationId)) >= MAX_MCP_SERVERS) {
    throw new McpServerError(409, "too_many_mcp_servers", `an organization can have at most ${MAX_MCP_SERVERS} MCP servers`);
  }
  try {
    return mapRow(
      await insertMcpServerRow(db, {
        id,
        organizationId: input.organizationId,
        repositoryId,
        name,
        url,
        credential,
        createdByPrincipalId: input.createdByPrincipalId ?? null,
      }),
    );
  } catch (err) {
    if ((err as { code?: string }).code === "23505") {
      throw new McpServerError(409, "mcp_server_name_taken", `an MCP server named "${name}" already exists`);
    }
    throw err;
  }
}

export async function listMcpServers(db: Db, organizationId: string): Promise<McpServer[]> {
  return (await selectMcpServerRows(db, organizationId)).map(mapRow);
}

export async function updateMcpServer(
  db: Db,
  input: {
    organizationId: string;
    serverId: string;
    enabled?: unknown;
    token?: unknown;
    authHeader?: unknown;
    publicKey?: string | undefined;
  },
): Promise<McpServer | null> {
  if (input.enabled !== undefined && typeof input.enabled !== "boolean") throw invalid("enabled must be true or false");
  const token = optionalText(input.token, "token");
  const authHeader = optionalText(input.authHeader, "authHeader");
  if (token === null && authHeader !== null) throw invalid("a header was given without a token to send in it");
  if (input.enabled === undefined && token === null) throw invalid("nothing to change: send enabled, or a token");
  if (!UUID_SHAPE.test(input.serverId)) return null;

  let row = await selectMcpServerRow(db, input.organizationId, input.serverId);
  if (row && token !== null) {
    const server = mapRow(row);
    row = await updateMcpServerCredentialRow(
      db,
      input.organizationId,
      server.id,
      seal({
        publicKey: input.publicKey,
        organizationId: input.organizationId,
        serverId: server.id,
        url: server.url,
        token,
        header: authHeader ?? server.authHeader,
      }),
    );
  }
  if (row && input.enabled !== undefined) {
    row = await updateMcpServerEnabledRow(db, input.organizationId, input.serverId, input.enabled);
  }
  return row ? mapRow(row) : null;
}

export async function deleteMcpServer(db: Db, organizationId: string, serverId: string): Promise<McpServer | null> {
  if (!UUID_SHAPE.test(serverId)) return null;
  const row = await deleteMcpServerRow(db, organizationId, serverId);
  return row ? mapRow(row) : null;
}

export async function freezeRunMcpServers(
  db: Db,
  engineeringRunId: string,
  task: { organizationId: string; repositoryId: string },
): Promise<void> {
  const rows = await selectEnabledMcpServerRows(db, task.organizationId, task.repositoryId);
  const frozen: RunMcpServer[] = rows.map(mapRow).map(({ id, name, url }) => ({ id, name, url }));
  await freezeRunMcpServersRow(db, engineeringRunId, JSON.stringify(frozen));
}

function isRunMcpServer(value: unknown): value is RunMcpServer {
  if (typeof value !== "object" || value === null) return false;
  const { id, name, url } = value as Record<string, unknown>;
  return typeof id === "string" && typeof name === "string" && typeof url === "string";
}

export async function makerMcpServers(
  db: Db,
  input: {
    engineeringRunId: string;
    modelApiDomain: string;
    privateKeys: readonly string[];
    allowLocalhostHttp?: boolean;
  },
): Promise<MakerMcpServers> {
  const run = await selectRunMcpServers(db, input.engineeringRunId);
  const frozen = Array.isArray(run?.servers) ? run.servers.filter(isRunMcpServer) : [];
  if (!run || frozen.length === 0) return { servers: [], unavailable: [] };
  const { organizationId, repositoryId } = run;

  const live = new Map(
    (await selectEnabledMcpServerRows(db, organizationId, repositoryId)).map(mapRow).map((server) => [server.id, server]),
  );
  const heldKeypairs = new Set(input.privateKeys.map((key) => keypairIdOf(publicKeyFromPrivate(key))));
  const servers: WorkerMcpServer[] = [];
  const unavailable: UnavailableMcpServer[] = [];
  for (const { id, name, url } of frozen) {
    const server = live.get(id);
    const reason = !server
      ? "it was removed or turned off after the run started"
      : problemWith(server, url, input.modelApiDomain, heldKeypairs, input.allowLocalhostHttp === true);
    if (!server || reason) {
      unavailable.push({ server: name, reason: reason ?? "it is unavailable" });
      continue;
    }
    servers.push({
      name,
      url,
      ...(server.authHeader
        ? { auth: { header: server.authHeader, resolveSecret: () => openToken(db, input.privateKeys, organizationId, server) } }
        : {}),
    });
  }
  return { servers, unavailable };
}

function problemWith(
  server: McpServer,
  frozenUrl: string,
  modelApiDomain: string,
  heldKeypairs: ReadonlySet<string>,
  allowLocalhostHttp: boolean,
): string | null {
  if (server.url !== frozenUrl) return "its URL is not the one the run was planned with";
  let host: string;
  try {
    host = parseBaseUrl(server.url, { allowLocalhostHttp }).hostname;
  } catch (err) {
    return err instanceof Error ? err.message : "its URL cannot be used";
  }
  if (host === modelApiDomain) return `${host} is the host the run's model is called on`;
  if (server.keypairId !== null && !heldKeypairs.has(server.keypairId)) {
    return "its token was stored for a key this deployment no longer holds; store the token again";
  }
  return null;
}

async function openToken(db: Db, privateKeys: readonly string[], organizationId: string, server: McpServer): Promise<string> {
  const sealed = await selectSealedMcpValue(db, organizationId, server.id);
  if (sealed === null) {
    throw new McpServerError(409, "mcp_server_gone", `the MCP server "${server.name}" was removed or turned off while its token was being used`);
  }
  return openSecret(privateKeys, sealContext(organizationId, server.id, server.url), sealed);
}

function mapRow(row: Record<string, unknown>): McpServer {
  return {
    id: row["id"] as string,
    organizationId: row["organization_id"] as string,
    repositoryId: (row["repository_id"] as string | null) ?? null,
    name: row["name"] as string,
    url: row["url"] as string,
    authHeader: (row["auth_header"] as string | null) ?? null,
    keypairId: (row["keypair_id"] as string | null) ?? null,
    last4: (row["last4"] as string | null) ?? null,
    enabled: row["enabled"] as boolean,
    createdByPrincipalId: (row["created_by_principal_id"] as string | null) ?? null,
    createdAt: row["created_at"] as Date,
    updatedAt: row["updated_at"] as Date,
  };
}
