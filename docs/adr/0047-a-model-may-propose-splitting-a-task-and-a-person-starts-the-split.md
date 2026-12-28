# ADR-0047: A model may propose splitting a task, and a person starts the split

- Status: Accepted
- Date: 2026-12-26
- Relates: [ADR-0012](0012-m6-task-understanding-extract-first-generate-fallback.md) (the approval gate),
  [ADR-0036](0036-batches-group-verified-runs-and-never-gate-them.md) (batches),
  [ADR-0046](0046-a-sub-task-owns-paths-and-the-verifier-holds-it-to-them.md) (owned paths)

## Context

A large task in one run is slow, hard to review and likely to hit its caps. Batches can run parts
side by side, but someone had to write the parts. A model can draft them; a wrong draft would spend
money on several runs at once, so it must not start them.

## Decision

**At intake, a big task gets one split proposal from a model, and nothing starts until a person
approves it.**

1. **When.** Six or more stated criteria, or a description of 4,000 characters or more, from GitHub,
   the API, Slack, Linear or Jira. The task may ask for it at any size, or refuse it. A sub-task is
   never split again, and a task is considered once. A task with attachments is not split, since its
   sub-tasks would not get the files, and neither is a follow-up run on an existing pull request.
2. **Who plans.** The checker's model, under the same independence rule as generated criteria. It
   sees the task and the list of file names on the default branch.
3. **Code checks the proposal.** Two to eight sub-tasks, disjoint owned paths, every stated criterion
   assigned and none reworded. Anything else is discarded.
4. **Failure means whole.** If the planner declines, errs or proposes something unusable, the task
   runs as one run and the reason is stored.
5. **The approval is the existing one.** The run waits at `WAITING_FOR_APPROVAL` with the same
   command, deadline and permissions. No state is added. The proposal shows the paths, criteria and
   the most it can spend.
6. **Approval makes one batch.** The batch and the approved plan are written in one transaction, and
   `batch.parent_task_id` is unique, so a repeated approval finds the same batch. The first run ends
   `CANCELLED` with stop reason `split`.
7. **Verification is unchanged.** Each sub-task is an ordinary run with its own criteria, verifier and
   draft pull request. Nothing verifies or gates the group.

## Consequences

- A big task now waits for a person where it used to start at once. `split: never` or
  `WINDKEEL_TASK_SPLIT=false` avoids that.
- Nothing checks that the merged parts add up to the whole task. The planner is told to keep criteria
  that need several parts in one sub-task, and the person approving can see where each one went.
- A split can cost more than one run: up to $100 together, or one run's cap if that is higher.
- The issue stays open when the sub-tasks finish. Closing it is a person's decision.
