# ADR-0048: The maker may use an organization's own MCP servers, and the verifier never does

- Status: Accepted
- Date: 2026-12-26
- Amends: [ADR-0014](0014-sandbox-secrets-brokered-keys-scoped-tokens-phased-egress.md) §3–§4 (execution-phase egress may also open the MCP endpoints an organization connected),
  [ADR-0027](0027-the-maker-harness-is-chosen-with-the-maker-model-and-frozen-per-run.md) §5 (MCP tools stay disallowed only when a run has no servers)

## Context

A maker often needs what is not in the repository: internal docs, a design system, an issue tracker.
Teams already reach these through MCP servers. ADR-0027 turned every MCP tool off, because a checkout
could otherwise start servers of its own, and ADR-0014 lets a running maker reach only its model.

## Decision

**An organization can connect remote MCP servers for its maker. The token stays at the egress proxy,
only the exact endpoint is reachable, and nothing about it reaches the verifier.**

1. **Remote servers over Streamable HTTP, with a static token.** No local (stdio) servers: their
   command and secrets would live in the sandbox. No OAuth yet. A URL is public https and passes the
   model-endpoint guard; hosts Windkeel itself uses are refused. A URL cannot be edited, because its
   token was given for that address.
2. **The token never enters a sandbox.** It is sealed like a model key and attached by the proxy to
   requests for that server's exact path. Every other path on the host is refused, and `Host` is pinned.
   The endpoints open when a turn launches and close at the next narrowing, before its diff is read.
3. **Frozen per run, and it only shrinks.** Planning records each enabled server's id, name and URL. One
   added later never joins. One deleted, turned off or unreadable is left out and named on the feed; the
   run goes on. A new token applies from the next turn.
4. **The maker only.** A verifier sandbox refuses the endpoints, and the verifier stage imports nothing
   of this feature (`invariant:check`). What a tool said is never evidence.
5. **Harnesses get names and URLs, from Windkeel's config only.** A checkout's own servers stay off.
6. **The feed shows which tool ran and whether it failed**, never arguments or results.
7. **`integrations.manage` changes servers; `runs.read` lists them.** Changes are audited.

## Consequences

- A compromised maker can use a connected server as fully as its token allows while a turn runs, and can
  send it repository code. There is no per-tool allowlist: only the harness could enforce one, and the
  maker controls the harness. The control is the token, so the docs ask for the narrowest one.
- Tool output is a new way for outsiders' text to reach the maker. The verifier remains the gate.
- Deleting a server does not cut off a turn that is already running.
- A host shared with the run's model endpoint is left out of that run.
