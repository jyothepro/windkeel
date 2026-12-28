# ADR-0043: A follow-up run fixes review feedback on the same pull request

- Status: Accepted; amended by ADR-0044
- Date: 2026-12-05
- Amends: [ADR-0009](0009-github-app-scope-for-milestone-6.md) (§3: one command, `/windkeel fix`, is read on a pull request), [ADR-0019](0019-run-branches-carry-the-issue-and-the-run.md) (a follow-up run writes its predecessor's branch)
- Builds on: [ADR-0003](0003-factory-domain-model-and-run-state-machine.md) (recovery is a new run; no new state or transition), [ADR-0017](0017-the-maker-outlives-verification-while-the-repair-loop-has-budget.md) (the maker ends when the pull request opens)

## Context

Review comments on a Windkeel pull request only become knowledge suggestions (ADR-0032). To act on
them, a person has to take over in a workspace (ADR-0029) or start a new run, which opens a second
pull request and moves the conversation. The maker that wrote the change is gone once the pull
request opens (ADR-0017 §3), so the change cannot be "resumed".

## Decision

**A fix request on a run waiting for a human starts a follow-up run: a new run of the same task
whose maker starts from the pull request's head, is told what reviewers asked for, is verified
from the original base like any run, and pushes to the same branch and pull request. The earlier
run ends as superseded.**

1. **Triggers.** `/windkeel fix [notes]` as a comment on the pull request, from someone with write
   access (the same check as `/windkeel approve`); a `changes_requested` review whose first line
   is `/windkeel fix`; `POST /v1/runs/{id}/fix`, the console's *Fix review comments* and
   `windkeel fix <run>`. Only a run in `WAITING_FOR_HUMAN` can be fixed.
2. **Feedback is recorded, not fetched.** Every review and review comment a person (not a bot)
   leaves on a Windkeel pull request is stored in `review_feedback`. A fix takes every entry on that
   pull request that no earlier follow-up addressed, plus the requester's notes, and marks them
   addressed by the new run. The feedback goes in the maker's first prompt, quoted, below the
   criteria, and is binding on *how*, never on *what*: the criteria are unchanged (the same rule
   as guidance, ADR-0023).
3. **The follow-up is an ordinary run** with `engineering_run.follow_up` set: the run it follows,
   the run whose branch it writes (`branchRunId`, inherited along a chain), the pull request and
   the predecessor's recorded base commit. It has its own rails, model snapshot, repair loop and
   evidence. Nothing about it is weaker: the verifier is provisioned exactly as ADR-0004 says,
   from the original base plus the candidate commits, so it judges the whole pull request.
4. **Maker start point.** The maker sandbox is created at the branch's current head (which
   includes any commits people pushed), and its recorded base is set back to the predecessor's
   base after checking that it is an ancestor. Environment snapshots stay default-branch-only
   (ADR-0031): the head descends from the snapshot's base.
5. **Branch.** The follow-up's candidates are pushed, fast-forward only, to
   `runBranchFor(branchRunId)`. `assertRunBranch` allows exactly that branch. `PR_CREATING`
   already adopts an open pull request for the branch whose head is the verified commit.
6. **The predecessor ends `CANCELLED`** with the reason "superseded by follow-up run …"; it held no
   sandbox. The pull request stays open; nothing closes it.

## Consequences

- Reviewers stay on one pull request; each fix adds a check run and evidence comment for the new
  verified commit.
- A task can have two runs that wrote the same pull request. Lookups by pull request take the
  newest run (`selectRunRowForPullRequest` already orders by `started_at`).
- Cancelled-run counts include superseded runs; their reason says so.
- A follow-up cannot be a takeover or pair session at intake, and is not offered on a run that
  has no pull request.
