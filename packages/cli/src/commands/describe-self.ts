import type { SelfView, WindkeelApi } from "../client/api.js";

const ORG_SOURCE = { flag: "--org", env: "WINDKEEL_ORG", file: "windkeel org use" } as const;

export function describeSelf(
  self: SelfView,
  context: Pick<WindkeelApi, "baseUrl" | "org" | "source"> | null = null,
): string[] {
  const lines: string[] = [];
  const p = self.principal;
  if (p) {
    const login = p.githubLogin ? ` (@${p.githubLogin})` : "";
    lines.push(`principal ${p.displayName ?? p.githubLogin ?? p.id}${login}  [${p.kind}]`);
  }
  if (self.account) lines.push(`account   ${self.account.name}  (${self.account.id})`);
  if (self.token) {
    const scope = self.token.organizationId ? `org ${self.token.organizationId} only` : "every org you are in";
    lines.push(`token     ${self.token.name}  ${self.token.permissions.join(", ")}  (${scope})`);
  } else if (self.via === "bootstrap") {
    lines.push("token     WINDKEEL_API_TOKEN  (the deployment's break-glass operator token; prefer a personal one)");
  } else if (self.token === null) {
    lines.push("token     —  (a session, not an API token)");
  }
  if (self.organizations) {
    if (self.organizations.length === 0) lines.push("orgs      —  (not a member of any organization)");
    for (const [index, org] of self.organizations.entries()) {
      const effective = effectiveIn(self, org);
      const current = context?.org && (context.org === org.id || context.org === org.name) ? "  *" : "";
      lines.push(
        `${index === 0 ? "orgs      " : "          "}${org.name}  (${org.id})  ${org.role}  ` +
          `can: ${effective.length ? effective.join(", ") : "nothing"}${current}`,
      );
    }
  }
  if (context?.org) {
    const from = context.source?.orgSource ? `  (from ${ORG_SOURCE[context.source.orgSource]})` : "";
    lines.push(`org       ${context.org}${from}`);
  }
  if (context?.source) {
    lines.push(
      context.source.tokenSource === "env"
        ? "source    WINDKEEL_API_TOKEN, from the environment"
        : context.source.tokenSource === "file"
          ? `source    ${context.source.credentialsPath}`
          : "source    passed in by the caller",
    );
  }
  if (context?.baseUrl) lines.push(`api       ${context.baseUrl}`);
  lines.push(`subject   ${self.subject}`);
  if (!self.principal) lines.push(`scopes    ${self.scopes.join(", ")}`);
  return lines;
}

function effectiveIn(self: SelfView, org: { id: string; permissions: string[] }): string[] {
  const token = self.token;
  if (!token) return org.permissions;
  if (token.organizationId && token.organizationId !== org.id) return [];
  return org.permissions.filter((permission) => token.permissions.includes(permission));
}
