# GitLab and Bitbucket repositories

A GitLab project (gitlab.com, or a self-managed host the operator allows) or a Bitbucket Cloud
repository can be connected next to GitHub ones. The run is the same: a maker, a separate verifier,
and a draft pull request with the verdict on it. The decision is
[ADR-0051](adr/0051-gitlab-and-bitbucket-repositories-connect-with-three-sealed-tokens.md).

## What the deployment needs

| Setting | Where | Why |
| --- | --- | --- |
| The GitHub App settings ([github-app.md](github-app.md)) | flow | People still sign in with GitHub, and the source-control client is only built when the App is configured |
| `WINDKEEL_SECRET_PUBLIC_KEY` / `WINDKEEL_SECRET_PRIVATE_KEY` | ingress / flow | Seals and opens the tokens. Without the first, connecting is `503 secrets_disabled` |
| `WINDKEEL_WEBHOOK_SIGNING_KEY` | ingress | Every webhook secret is derived from it. Without it, connecting is `503 webhook_signing_unconfigured` |
| `WINDKEEL_GITLAB_HOSTS` | ingress | Optional. Comma-separated self-managed GitLab hosts, such as `gitlab.example.com`. The control plane and the sandboxes call these hosts, so list only ones you run |

## Three tokens

Make three tokens on the repository, one per job, so that the verifier never holds one that can push.

| Token | GitLab project access token | Bitbucket repository access token |
| --- | --- | --- |
| API | role Developer, scope `api` | Repositories: Read, Pull requests: Write |
| Push | role Developer, scope `write_repository` | Repositories: Write |
| Read | role Reporter, scope `read_repository` | Repositories: Read |

Bitbucket's documentation does not say which scope setting a commit status needs. If the API token
is refused there, give it Repositories: Write as well.

The run's branch starts with `windkeel/`. If a branch rule stops the push token from creating it, the
run fails when it pushes.

Protect the default branch so that these tokens cannot merge into it. Windkeel never merges, but
GitLab has no scope that opens a merge request and cannot also merge one.

## Connect

**Settings, Repository access, GitLab and Bitbucket** takes the repository's address and the three
tokens. Or call `POST /v1/repositories/connections` with `url`, `apiToken`, `pushToken`, `readToken`
and `intake` (needs `repositories.manage`).

Windkeel checks the tokens against the host before it stores anything. It refuses a read token that
can push, a fork, a host that is not allowed, and a repository another organization connected. The
repository is granted to your organization at once. Connecting it again replaces the tokens and keeps
the same webhook. Tokens expire on the host's schedule and are not renewed, so replace them before then.

Disconnecting deletes the tokens and removes access. A run still going there can no longer push.

## Webhook

Connecting answers a secret and a path. On the host, add a webhook to
`https://<ingress>/api/intake/<provider>/<connection id>` with that secret.

| | GitLab | Bitbucket |
| --- | --- | --- |
| Where the secret goes | Secret token | Secret |
| Events to send | Issues events, Comments, Merge request events | Pull request: Merged, Declined, Comment created |
| An issue labelled `windkeel` starts a run | yes, with **Take intake** on | no, Bitbucket has no issues |
| Removing the label cancels the run | yes | no |
| `/windkeel approve` and `/windkeel cancel` in an issue comment | yes | no |
| Merging or closing the pull request ends the run | yes | yes |
| A comment on a changed line becomes a suggested lesson | yes | yes |

Only someone with at least the Developer role can start, approve or cancel a run through a GitLab
issue. Confidential issues and internal notes are never read.

## What differs from GitHub

- The verdict is a commit status, not a check run. A warning is a success with `WARN` in its text.
- Merging from the console is GitHub-only. The console links to the pull request instead.
- `/windkeel fix` in a comment, and fixing CI on its own, are GitHub-only. The console's button to fix
  review feedback works on every host, but it does not announce the new run on the pull request.
- `windkeel checkout` works for GitLab. Bitbucket has no pull request refs, so check out the branch.
- Bitbucket Data Center is not supported.
