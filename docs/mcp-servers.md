# MCP servers for the coding agent

Connect your organization's own MCP servers, and the maker can call their tools while it works. The
verifier never uses them. Decision: [ADR-0048](adr/0048-the-maker-may-use-an-organizations-own-mcp-servers-and-the-verifier-never-does.md).
This is not Windkeel's own MCP server, which lets your agent drive Windkeel: see [agent-integration.md](agent-integration.md).

## Add a server

In the console, open **Settings → MCP servers**, or call the API. Changing servers needs `integrations.manage`.

```sh
curl -X POST "$WINDKEEL_API/v1/mcp-servers" -H "authorization: Bearer $WINDKEEL_API_TOKEN" \
  -H 'content-type: application/json' \
  -d '{"name":"docs","url":"https://mcp.example.com/mcp","token":"…"}'
```

| Field | |
| --- | --- |
| `name` | 1–32 lower-case letters, digits and hyphens; unique in the organization. The agent sees it. |
| `url` | A public https URL on the standard port, speaking MCP over Streamable HTTP. No query string. It cannot be changed: delete the server and add it again. |
| `repositoryId` | Optional. Leave it out to offer the server on every repository. |
| `token` | Optional. Sent as `Authorization: Bearer <token>`, or as given when it already has a scheme (`Basic …`). |
| `authHeader` | Optional. Another header for the token, such as `X-Api-Key`; it is then sent as is. |

`PATCH /v1/mcp-servers/{id}` takes `enabled`, or a new `token` (with `authHeader`). `DELETE` removes the
server and its token. An organization can have 20 servers. Storing a token needs the deployment's
`WINDKEEL_SECRET_PUBLIC_KEY` and `WINDKEEL_SECRET_PRIVATE_KEY`, as model credentials do.

Not supported yet: servers that sign in with OAuth, servers started as a local command (stdio), the older
HTTP+SSE transport, and servers on a private network.

## What a run does with them

- A run gets the servers that are enabled when it is planned. One you add later is used by later runs.
- Turning a server off or deleting it takes effect at the run's next turn. A turn already running keeps it.
- A server that cannot be used is left out, and the run's activity says so. The run does not fail.
- The activity shows each tool called and whether it failed, not what was sent or returned.

## Choose the token carefully

The agent can call every tool the server offers, with everything the token allows, and can send the
server code from the repository. Windkeel keeps the token out of the sandbox and allows only the server's
exact URL, but it cannot tell a good call from a bad one. Use a read-only token, limited to what the work
needs, and connect only servers you would trust with the code.
