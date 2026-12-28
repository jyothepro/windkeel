import type { NetworkEndpoint } from "../sandbox/provider.js";

export interface WorkerMcpServer {
  name: string;
  url: string;
  auth?: { header: string; resolveSecret: () => Promise<string> };
}

export function mcpEndpoints(servers: readonly WorkerMcpServer[] | undefined): NetworkEndpoint[] {
  return (servers ?? []).map(({ name, url, auth }) => {
    const { hostname, pathname } = new URL(url);
    return { domain: hostname, path: pathname, label: `MCP server ${name}`, ...(auth ? { auth } : {}) };
  });
}

export function claudeMcpConfig(servers: readonly WorkerMcpServer[]): { mcpServers: Record<string, { type: "http"; url: string }> } {
  return { mcpServers: Object.fromEntries(servers.map(({ name, url }) => [name, { type: "http" as const, url }])) };
}

export function codexMcpArgs(servers: readonly WorkerMcpServer[] | undefined): string[] {
  return (servers ?? []).flatMap(({ name, url }) => ["-c", `mcp_servers.${name}={ url = ${JSON.stringify(url)} }`]);
}
