# ADR-0045: Task attachments are part of the request and reach only the maker

- Status: Accepted
- Date: 2026-12-26
- Relates: [ADR-0004](0004-verification-runs-in-a-fresh-independent-sandbox.md) (the verifier's input),
  [ADR-0014](0014-sandbox-secrets-brokered-keys-scoped-tokens-phased-egress.md) (sandboxes and their egress),
  [ADR-0015](0015-evidence-retention-outcome-tiered-with-tombstones.md) (the retention sweep this extends),
  [ADR-0035](0035-maker-screenshots-are-not-evidence.md) (files that travel the other way)

## Context

Work is often easiest to describe with a file: a screenshot of the bug, a mockup, a log, a sample CSV.
A task was text only, and the maker's execution-phase egress cannot fetch a link, so a pasted URL to an
image reached nobody.

## Decision

**A person can attach files to a task. The maker gets them in its sandbox; the verifier does not.**

1. **Upload, then claim.** `POST /v1/tasks/attachments` stores one file of at most 4 MB (the deployment's
   request body limit is 4.5 MB) and returns an id. `POST /v1/tasks` takes up to ten ids and claims them in
   the task's own transaction: an id that is unknown in the organization, already claimed, or more than 24
   hours old refuses the whole task.
2. **The bytes decide the type.** The server ignores the client's content type. Only PNG, JPEG, GIF and WebP
   are ever served inline; everything else is a download, with `nosniff` and a sandboxing CSP.
3. **Placed outside the checkout.** Before the maker's first turn each file is read from the object store,
   checked against its hash and written to a directory outside the checkout. The prompt lists the paths. The
   candidate cannot pick a file up by accident, and no harness needs its own image flag. A run whose file
   cannot be read fails and names it, rather than guessing at a mockup nobody can see.
4. **Never the verifier's.** Nothing that verifies reads an attachment. Acceptance criteria stay text: the
   composer tells the person to write down whatever must be true. Showing files to the checker would change
   the evidence format, and needs its own decision.
5. **Retention.** An unclaimed upload is deleted after 48 hours. A claimed file is deleted 30 days after the
   task's last run ends; its row stays as a tombstone, and running that task again is refused with
   `409 attachments_expired`.

## Consequences

- A change can match its criteria and still miss the mockup. The verdict does not cover what only a file says.
- Whether the maker can read an image depends on its model; the harnesses open images by path.
- A bucket is required. Without one, uploads answer `503 storage_unconfigured` and tasks work as before.
- Files arrive through the console, the API and the CLI. Images in GitHub, Slack, Linear and Jira items, and
  files on guidance to a live run, are not carried over.
