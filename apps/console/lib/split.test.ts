import assert from "node:assert/strict";
import { test } from "node:test";
import { decisionFor, nextAction, type DecisionFacts } from "./decision.ts";
import { splitChoice, splitHeadline } from "./split.ts";

const facts = (over: Partial<DecisionFacts>): DecisionFacts => ({
  state: "WAITING_FOR_APPROVAL",
  finalVerdict: null,
  prNumber: null,
  prMergedAt: null,
  stopReason: null,
  criteriaCount: 6,
  criteriaGeneratedBy: null,
  criteriaSatisfied: null,
  stopReasonText: null,
  hasPullRequest: false,
  ...over,
});

test("a proposed split asks for the split, not for criteria", () => {
  const d = decisionFor(facts({ split: { count: 3, totalSpendCapUsd: 75, criteriaWrittenByModel: false } }));
  assert.match(d.needs, /Approve the split into 3 sub-tasks/);
  assert.match(d.consequence ?? "", /\$75/);
  assert.equal(d.primary, "approve");
  assert.equal(d.approveLabel, "Approve split");
  assert.equal(d.secondary, "cancel");
  assert.equal(decisionFor(facts({})).approveLabel, undefined);
});

test("a run that ended in a split is not shown as a plain cancellation", () => {
  const split = facts({ state: "CANCELLED", stopReason: "split", split: { count: 3, totalSpendCapUsd: 75, criteriaWrittenByModel: false } });
  assert.equal(nextAction(split), "Split into sub-tasks");
  assert.equal(decisionFor(split).primary, null);
  assert.match(decisionFor(split).why, /3 sub-tasks/);
  assert.equal(nextAction(facts({ state: "CANCELLED" })), "Cancelled");
  assert.equal(decisionFor(facts({ state: "CANCELLED" })).primary, "run_again");
});

test("the split choice and headline", () => {
  assert.equal(splitChoice("propose"), "propose");
  assert.equal(splitChoice("always"), null);
  assert.equal(splitHeadline({ state: "proposed", slices: [{}, {}] as never }), "2 proposed sub-tasks");
});
