import type { Page } from "@windkeel/api-contract";
import {
  createMcpServer as storeCreate,
  deleteMcpServer as storeDelete,
  listMcpServers,
  updateMcpServer as storeUpdate,
  type McpServer,
} from "@windkeel/factory/integrations";
import { type ApiDeps, type ApiResult, type Scope, audited, field, notFound, ok } from "./common.js";

export async function mcpServers(deps: ApiDeps, scope: Scope): Promise<ApiResult> {
  const items = await listMcpServers(deps.pool, scope.organizationId);
  return ok({ items: items.map(mcpServerView), endCursor: null, hasNextPage: false } satisfies Page<unknown>);
}

export async function createMcpServer(deps: ApiDeps, scope: Scope, body: unknown): Promise<ApiResult> {
  const server = await audited(
    deps,
    scope,
    (tx) =>
      storeCreate(tx, {
        organizationId: scope.organizationId,
        name: field(body, "name"),
        url: field(body, "url"),
        repositoryId: field(body, "repositoryId"),
        token: field(body, "token"),
        authHeader: field(body, "authHeader"),
        publicKey: deps.secretPublicKey,
        createdByPrincipalId: scope.principalId,
        endpoint: deps.modelEndpoint,
      }),
    (done) => ({ action: "mcp_server.created", target: { type: "mcp_server", id: done.id }, detail: { name: done.name, url: done.url, repositoryId: done.repositoryId } }),
  );
  return { status: 201, body: { server: mcpServerView(server) } };
}

export async function updateMcpServer(deps: ApiDeps, scope: Scope, serverId: string, body: unknown): Promise<ApiResult> {
  const token = field(body, "token");
  const server = await audited(
    deps,
    scope,
    (tx) =>
      storeUpdate(tx, {
        organizationId: scope.organizationId,
        serverId,
        enabled: field(body, "enabled"),
        token,
        authHeader: field(body, "authHeader"),
        publicKey: deps.secretPublicKey,
      }),
    (done) =>
      done
        ? { action: "mcp_server.updated", target: { type: "mcp_server", id: done.id }, detail: { name: done.name, enabled: done.enabled, tokenReplaced: token !== undefined } }
        : null,
  );
  return server ? ok({ server: mcpServerView(server) }) : notFound("MCP server");
}

export async function deleteMcpServer(deps: ApiDeps, scope: Scope, serverId: string): Promise<ApiResult> {
  const removed = await audited(
    deps,
    scope,
    (tx) => storeDelete(tx, scope.organizationId, serverId),
    (done) => (done ? { action: "mcp_server.deleted", target: { type: "mcp_server", id: done.id }, detail: { name: done.name, url: done.url } } : null),
  );
  return removed ? ok({ deleted: removed.id }) : notFound("MCP server");
}

function mcpServerView(server: McpServer) {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    repositoryId: server.repositoryId,
    enabled: server.enabled,
    authHeader: server.authHeader,
    last4: server.last4,
    createdAt: server.createdAt.toISOString(),
    updatedAt: server.updatedAt.toISOString(),
  };
}
