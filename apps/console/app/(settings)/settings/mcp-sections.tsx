import { ConfirmAction } from "../../../components/confirm-action.tsx";
import { Toggle } from "../../../components/automation-controls.tsx";
import { SimpleForm } from "../../../components/simple-form.tsx";
import { Badge } from "../../../components/status.tsx";
import { automations, listGrants } from "../../../lib/api.ts";
import { time } from "../../../lib/format.ts";
import { canManage } from "../../../lib/permissions.ts";
import type { McpServer, OrganizationView } from "../../../lib/types.ts";
import { addMcpServer, deleteMcpServer, replaceMcpServerToken, setMcpServerEnabled } from "./actions.ts";
import { ReadOnlyNote, muted, repoNamer } from "./automation-sections.tsx";

function ServerRow({ server, repository, manage }: { server: McpServer; repository: string; manage: boolean }) {
  return (
    <li className="console-list__static console-endpoint">
      <span className="console-list__main">
        <span className="console-list__title">
          {server.name}{" "}
          {server.enabled ? null : (
            <Badge small intent="warning">
              off
            </Badge>
          )}
        </span>
        <span className="console-list__next oq-mono">{server.url}</span>
        <span className="console-meta">
          {repository} · {server.authHeader ? `token ending ${server.last4} in ${server.authHeader}` : "no token"} · added {time(server.createdAt)}
        </span>
        {manage ? (
          <details className="console-inline-edit">
            <summary className="console-meta">{server.authHeader ? "Replace token" : "Add a token"}</summary>
            <SimpleForm action={replaceMcpServerToken.bind(null, server.id)} submitLabel="Save token">
              <div className="oq-field">
                <label className="oq-field__label" htmlFor={`mcp-token-${server.id}`}>
                  New token
                </label>
                <input id={`mcp-token-${server.id}`} name="token" type="password" className="oq-input oq-input--mono" autoComplete="off" required />
                <p className="oq-field__hint">Runs use it from their next turn.</p>
              </div>
            </SimpleForm>
          </details>
        ) : null}
      </span>
      {manage ? (
        <span className="console-row-actions">
          <Toggle id={`mcp-on-${server.id}`} label="Enabled" checked={server.enabled} save={setMcpServerEnabled.bind(null, server.id)} />
          <ConfirmAction
            label="Delete"
            question={`Delete “${server.name}”?`}
            consequence="Its stored token is deleted too. Runs in progress stop using it from their next turn."
            confirmLabel="Delete server"
            run={deleteMcpServer.bind(null, server.id)}
          />
        </span>
      ) : null}
    </li>
  );
}

export async function McpServers({ org }: { org: OrganizationView }) {
  const manage = canManage("mcp-servers", org.permissions);
  const [servers, grants] = await Promise.all([automations.listMcpServers(org.id), listGrants(org.id)]);
  const repoName = repoNamer(grants);
  return (
    <>
      <section className="console-section">
        <h2>Servers</h2>
        <p className="oq-muted" style={muted}>
          The coding agent can call every tool these servers offer, and can send them code from the repository it is working on. A new server applies to runs
          that start after you add it.
        </p>
        {servers.length ? (
          <ul className="console-list">
            {servers.map((server) => (
              <ServerRow key={server.id} server={server} manage={manage} repository={server.repositoryId ? repoName(server.repositoryId) : "every repository"} />
            ))}
          </ul>
        ) : (
          <p className="oq-muted" style={muted}>
            No servers yet.
          </p>
        )}
        {manage ? null : <ReadOnlyNote permission="integrations.manage" />}
      </section>
      {manage ? (
        <section className="console-section">
          <h2>Add a server</h2>
          <SimpleForm action={addMcpServer} submitLabel="Add server">
            <div className="console-composer-form__row">
              <div className="oq-field">
                <label className="oq-field__label" htmlFor="mcp-name">
                  Name
                </label>
                <input id="mcp-name" name="name" className="oq-input" placeholder="docs" pattern="[a-z][a-z0-9\-]{0,31}" maxLength={32} autoComplete="off" required />
                <p className="oq-field__hint">Lower-case letters, digits and hyphens.</p>
              </div>
              <div className="oq-field">
                <label className="oq-field__label" htmlFor="mcp-url">
                  URL
                </label>
                <input id="mcp-url" name="url" type="url" className="oq-input oq-input--mono" placeholder="https://mcp.example.com/mcp" autoComplete="off" required />
                <p className="oq-field__hint">A public https address that speaks MCP over Streamable HTTP.</p>
              </div>
              <div className="oq-field">
                <label className="oq-field__label" htmlFor="mcp-repo">
                  Repository
                </label>
                <select id="mcp-repo" name="repositoryId" className="oq-input" defaultValue="">
                  <option value="">Every repository</option>
                  {grants.map((g) => (
                    <option key={g.repositoryId} value={g.repositoryId}>
                      {g.fullName}
                    </option>
                  ))}
                </select>
              </div>
            </div>
            <div className="console-composer-form__row">
              <div className="oq-field">
                <label className="oq-field__label" htmlFor="mcp-token">
                  Token (optional)
                </label>
                <input id="mcp-token" name="token" type="password" className="oq-input oq-input--mono" autoComplete="off" />
                <p className="oq-field__hint">Stored encrypted and never put in the agent&apos;s sandbox. Give it the least access that works, read-only if you can.</p>
              </div>
              <div className="oq-field">
                <label className="oq-field__label" htmlFor="mcp-header">
                  Header (optional)
                </label>
                <input id="mcp-header" name="authHeader" className="oq-input oq-input--mono" placeholder="Authorization" autoComplete="off" />
                <p className="oq-field__hint">Leave empty to send the token as a bearer token.</p>
              </div>
            </div>
          </SimpleForm>
        </section>
      ) : null}
    </>
  );
}
