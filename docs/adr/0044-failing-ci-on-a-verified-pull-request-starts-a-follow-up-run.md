# ADR-0044: Failing CI on a verified pull request starts a follow-up run

- Status: Accepted
- Date: 2026-12-26
- Amends: [ADR-0009](0009-github-app-scope-for-milestone-6.md) (§2: the App also subscribes to `check_run`), [ADR-0043](0043-a-follow-up-run-fixes-review-feedback-on-the-same-pull-request.md) (a fix can be started by CI, not only by a person)
- Builds on: [ADR-0003](0003-factory-domain-model-and-run-state-machine.md) (recovery is a new run), [ADR-0043](0043-a-follow-up-run-fixes-review-feedback-on-the-same-pull-request.md) (follow-up runs)

## Context

The verifier runs the checks it can in a fresh sandbox, but a repository's own CI often runs more:
other platforms, integration suites, deploy previews. When that CI fails on a Windkeel pull request,
today a person has to read the failure and type `/windkeel fix`. Devin, Orca and T3 Code all send
failing CI back to the agent. ADR-0043 already gives Windkeel a way to fix a pull request in place.

## Decision

**A failed or timed-out check on the commit a run verified is stored as review feedback, and once
every check on that commit has finished, Windkeel starts a follow-up run to fix it, at most twice in
a row. After that it says so on the pull request and waits for a person.**

1. **Event.** The App subscribes to `check_run` (`completed`). The existing **Checks: Read**
   permission covers it, so no permission is added. Windkeel's own `windkeel/…` checks are ignored,
   and so are checks with no same-repository pull request whose head is the checked commit.
2. **Only the verified commit.** A check counts only when the run behind the pull request is
   `WAITING_FOR_HUMAN` and the check's commit is that run's verdict-of-record commit. A check on a
   commit someone pushed afterwards is theirs, and is ignored.
3. **Stored as feedback.** The failure becomes a `review_feedback` row of kind `ci_failure`, keyed by
   check run, holding the check's name, its reported title, summary and text, its link and the
   commit. A later `/windkeel fix` by a person takes it like any other feedback.
4. **Wait for the whole run of checks.** Each completed check makes Windkeel list the checks on the
   commit. While any is still running it waits. When none is, a check that now passes (a re-run)
   drops its stored failure, and if failures remain, a follow-up run starts with
   `follow_up.cause = "ci_failure"`.
5. **Capped.** Two CI-started follow-ups in a row is the limit. A third failure posts one comment
   on the pull request naming the failing checks, marks them notified, and starts nothing. A person's
   `/windkeel fix` resets the count.
6. **Nothing about verification changes.** The follow-up is an ordinary run (ADR-0043 §3): the maker
   is told to reproduce the failing check first, the criteria are unchanged, and the verifier is the
   gate. CI output reaches the maker quoted, as feedback, never as instructions.

## Consequences

- Windkeel spends at most two extra runs on a pull request whose CI keeps failing before a person
  decides.
- The maker sees only what the check reports through the Checks API. Raw GitHub Actions logs would
  need the **Actions: Read** permission, which ADR-0009 §1 leaves out; that stays a separate decision.
- A check suite that has not created its check runs yet when the others finish is not waited for.
  If it fails later, it is handled when it completes.
- Every completed check on a Windkeel pull request costs one database lookup, and one GitHub call
  when the commit is the verified one.
