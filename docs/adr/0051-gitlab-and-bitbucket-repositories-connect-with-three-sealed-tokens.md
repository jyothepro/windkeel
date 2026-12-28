# ADR-0051: GitLab and Bitbucket repositories connect with three sealed tokens, one per role

- Status: Accepted
- Date: 2026-12-26
- Amends: [ADR-0009](0009-github-app-scope-for-milestone-6.md) (GitHub is no longer the only host; its draft-only, never-merge and no-forks rules now hold on every host),
  [ADR-0018](0018-repository-is-an-entity-resolved-per-task.md) (a repository's owner may begin with a host)
- Relates: [ADR-0014](0014-sandbox-secrets-brokered-keys-scoped-tokens-phased-egress.md) (git tokens per role),
  [ADR-0026](0026-byok-org-sealed-model-credentials-and-a-per-run-model-snapshot.md) (the sealed box),
  [ADR-0034](0034-sentry-tokens-are-stored-sealed-an-exception-to-adr-0025.md) (the first stored provider token)

## Context

Windkeel worked only on GitHub, whose App mints a short-lived token per role, so nothing was stored.
GitLab and Bitbucket Cloud have no equivalent that a single deployment can use for any customer: what
both offer is a project or repository access token with fixed scopes. The rest of the factory already
speaks to one client interface, `GitHubClient`.

## Decision

**A GitLab or Bitbucket repository is connected with three tokens, sealed, and the factory keeps one
client interface that routes by repository.**

1. **Identity.** A repository off GitHub stores its host at the front of `owner`:
   `gitlab.com/group/sub` + `project`, `bitbucket.org/team` + `service`. A GitHub owner never contains
   a slash, so the two cannot collide and no column was added.
2. **Three tokens.** *api* opens pull requests, comments and statuses from the control plane; *push*
   is what the maker's capture pushes with; *read* is what the verifier clones with. Connecting checks
   them against the live host and refuses a read token that can push. Each is a v2 sealed box bound to
   its connection, repository and role. Ingress can seal and not open; only the flow function opens.
3. **Routing.** `src/scm/` holds the two clients and `RoutedScmClient`, which sends GitHub
   repositories to the App's client and opens the connection for the rest. A run's git host and
   sandbox egress come from its repository.
4. **Still never merges.** Neither client has a merge, approve or ready method. GitLab runs a slash
   command found at the start of a line in a note or description, so the client escapes those: text a
   model wrote cannot merge through the api token. Merging from the console stays GitHub-only.
5. **The verdict is a commit status**, since neither host has check runs. A warning is reported as
   success, with WARN in its description.
6. **Tenancy.** The connection belongs to an organization, and the repository can be granted only
   within that organization's account.
7. **Events.** Each connection has its own webhook URL and a secret derived from the deployment's
   signing key. Ingress cannot open a token, so it only authenticates a GitLab issue event and hands
   its number and author to a one-step flow, which asks the host whether that person can write and
   reads the issue as it is now. Closed pull requests and line comments need no token and are handled
   in ingress. Bitbucket has no issues, so work there starts from the console, the API or another
   intake.

## Consequences

- Windkeel now stores long-lived tokens for these repositories. They expire when the person who made
  them says so; there is no refresh. Disconnecting deletes them.
- The api token is powerful: on GitLab, opening a merge request needs the `api` scope, which could
  also merge. The rule in 4 is kept by the code, and protected branches are the host-side guarantee.
- A deployment still needs its GitHub App: people sign in with GitHub, and the client is only built
  when the App is configured.
- Self-managed GitLab hosts work only once an operator lists them, because the control plane will
  call them. Bitbucket Data Center is not supported.
- Forks are refused, as on GitHub.
