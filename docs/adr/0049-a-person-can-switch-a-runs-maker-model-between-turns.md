# ADR-0049: A person can switch a run's maker model between turns, and the checker is independent of every maker it had

- Status: Accepted
- Date: 2026-12-26
- Amends: [ADR-0010](0010-maker-checker-model-policy-pre-byok.md) §3 (independence now covers every maker a run had),
  [ADR-0011](0011-repair-loop-policy-and-run-safety-rails.md) §2 (nothing changes between attempts *unless a person asks*),
  [ADR-0026](0026-byok-org-sealed-model-credentials-and-a-per-run-model-snapshot.md) §4 and
  [ADR-0027](0027-the-maker-harness-is-chosen-with-the-maker-model-and-frozen-per-run.md) §2 (the snapshot can be switched)

## Context

A run kept the models it was frozen with at intake; trying another meant a new run, which throws away
the work so far. People want to move a task to a stronger or cheaper model while it works. The rule
existed for three reasons that still hold: a silent escalation hides cost, two agents in one checkout
corrupt it, and a checker from the maker's own vendor is not an independent one.

## Decision

**A run's maker model changes only when a person asks, only between maker turns, and never leaves a
checker that shares a vendor with any model that worked on the run.**

1. **An intent.** `POST /v1/runs/{id}/model` records a `run_model_switch` row and answers `202`, while
   the run is `IMPLEMENTING`, `REPAIRING` or `VERIFYING`. A later request replaces a waiting one.
   Policies, budgets and failures never switch a model.
2. **At the turn boundary.** Harnesses report usage only when a turn ends, so interrupting one would
   leave its spend unrecorded. Asked while implementing, the current turn ends and is committed, then
   the new model takes a turn before anything is verified. Asked while verifying or repairing, it takes
   the next repair, if there is one. A take over goes first.
3. **A new session on the same checkout.** The new model starts cold with the task, a note that it
   takes over, the earlier model's last message marked as a claim, the guidance given so far and any
   repair packet. Its diff is measured from the run's original base. Repository knowledge is not added to
   a repair turn, which stays on the verifier's side of ADR-0032.
4. **Independent of every maker.** The snapshot keeps `earlierMakers`. A checker is chosen only if it
   is independent of the current maker and all of them; a switch that would leave none is refused, and
   a run that has none fails. The request may name another checker.
5. **Refused, not fatal.** The request is checked when made and again when applied. If the second check
   fails (a revoked key, a harness missing from the sandbox) the reason is recorded and the run goes on
   with the model it had. Nothing is installed once a maker has run (ADR-0014); with
   `WINDKEEL_HARNESS_INSTALL=pinned`, provisioning installs every enabled harness.
6. **Each model answers for its own work.** Agent runs, candidates and cost events carry the model that
   did them, and the evidence package lists the commits by model.

## Consequences

- With only OpenAI and Anthropic checkers, switching a run between those two vendors is refused unless
  the request names a checker from a third.
- A switch asked for during verification goes unused when verification passes.
- The new model has no memory of the earlier session beyond what §3 gives it, and pays to read the code.
- Caps, repair attempts and the verifier are unchanged; a switch resets none of them.
