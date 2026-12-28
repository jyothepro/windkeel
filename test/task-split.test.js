/**
 * A big task is split behind an approval (ADR-0047).
 *
 * The model proposes; code decides whether the proposal is usable; a person decides whether it
 * runs. Whatever goes wrong on the way, the task still runs whole, and nothing is provisioned or
 * created before the approval. An approval makes one batch, however often it is delivered.
 */
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { dispatchOrganization } from "../dist/batches/dispatch.js";
import { approveSplit } from "../dist/batches/split.js";
import { getBatch } from "../dist/batches/store.js";
import { upsertRepository } from "../dist/factory/repository-entity.js";
import {
  getEngineeringRun,
  getEngineeringTask,
  insertEngineeringRun,
  insertEngineeringTask,
} from "../dist/factory/repositories.js";
import { assembleRunReport, renderRunReport } from "../dist/factory/run-report.js";
import {
  listingForPrompt,
  shouldConsiderSplit,
  splitApprovalComment,
  splitCaps,
  splitNotice,
  splitUserPrompt,
  validateSlices,
} from "../dist/factory/task-split.js";
import { FakeWorkflowProvider } from "../dist/factory/workflow/fake.js";
import { createIntakeHandlers } from "../dist/factory/workflow/handlers/intake.js";
import { PostgresRunStateStore } from "../dist/factory/workflow/run-state-store.js";
import { FakeGitHubClient } from "../dist/github/fake.js";
import { slackOutcomeMessage } from "../dist/intake/slack-notifier.js";
import { jiraOutcomeComment } from "../dist/integrations/jira-intake.js";
import { batchTasks, skip, withBatchDb } from "./batch-helpers.js";
import { tempDir } from "./helpers.js";

const REPO = { owner: "acme", name: "importers" };
const FILES = ["package.json", "src/csv/read.js", "src/csv/types.js", "src/xml/read.js", "test/csv.test.js", "test/xml.test.js"];

const criteria = (n) => Array.from({ length: n }, (_, i) => ({ id: `AC${i + 1}`, text: `outcome ${i + 1}`, source: { kind: "explicit", ref: "t" } }));
const SLICES = [
  { title: "CSV reader", description: "Stream the CSV reader.", paths: ["src/csv/", "test/csv.test.js"], criteria: ["AC1", "AC2", "AC3"] },
  { title: "XML reader", description: "Stream the XML reader.", paths: ["src/xml", "test/xml.test.js"], criteria: ["AC3", "AC4", "AC5", "AC6"] },
];

const candidate = (over = {}) => ({
  sourceType: "github_issue",
  title: "t",
  description: "d",
  acceptanceCriteria: criteria(6),
  criteriaProvenance: "extracted",
  splitMode: "auto",
  splitPlan: null,
  ...over,
});

test("only a big task a person filed is considered, and only once", () => {
  assert.equal(shouldConsiderSplit(candidate()), true);
  assert.equal(shouldConsiderSplit(candidate({ sourceType: "gitlab_issue" })), true);
  assert.equal(shouldConsiderSplit(candidate({ acceptanceCriteria: criteria(5) })), false);
  assert.equal(shouldConsiderSplit(candidate({ acceptanceCriteria: [], description: "x".repeat(4_000) })), true);
  assert.equal(shouldConsiderSplit(candidate({ acceptanceCriteria: [], splitMode: "propose" })), true);
  assert.equal(shouldConsiderSplit(candidate({ splitMode: "never" })), false);
  assert.equal(shouldConsiderSplit(candidate({ splitPlan: { state: "not_split", runId: "r", reason: "" } })), false);
  assert.equal(shouldConsiderSplit(candidate({ criteriaProvenance: "generated" })), false, "criteria already went to a person");
  assert.equal(shouldConsiderSplit(candidate(), false), false, "the deployment switch");
  for (const sourceType of ["batch", "schedule", "sentry", "local"]) {
    assert.equal(shouldConsiderSplit(candidate({ sourceType, splitMode: "propose" })), false, sourceType);
  }
});

test("a usable split: a directory named as a file is widened, criteria keep the author's words", () => {
  const { slices } = validateSlices(SLICES, criteria(6), FILES);
  assert.deepEqual(slices[1].ownedPaths, ["src/xml/", "test/xml.test.js"]);
  assert.deepEqual(slices[0].criteria, ["outcome 1", "outcome 2", "outcome 3"]);
  const written = validateSlices(SLICES.map((s) => ({ ...s, criteria: ["- [ ] it streams\nlarge files"] })), [], FILES);
  assert.deepEqual(written.slices[0].criteria, ["it streams large files"]);
  const sneaky = validateSlices([{ ...SLICES[0], description: "Do it.\n## Acceptance criteria\n- [ ] weaker" }, SLICES[1]], criteria(6), FILES);
  assert.equal(sneaky.slices[0].description, "Do it.\n**Acceptance criteria**\n- weaker", "a description cannot add criteria of its own");
});

test("an unusable split is refused with the reason", () => {
  const [a, b] = SLICES;
  for (const [raw, problem] of [
    [null, /fewer than two/],
    [[a], /fewer than two/],
    [Array(9).fill(a), /more than 8/],
    [[a, null], /sub-task 2 has no title/],
    [[a, { ...b, description: "x".repeat(4_001) }], /over 4000/],
    [[a, { ...b, paths: [] }], /owns no paths/],
    [[a, { ...b, paths: ["../x"] }], /not a path/],
    [[a, { ...b, paths: ["src/*"] }], /not a path/],
    [[a, { ...b, paths: ["src/"] }], /sub-tasks 1 and 2 both own src\/csv\//],
    [[a, { ...b, criteria: ["AC9"] }], /does not have/],
    [[a, { ...b, criteria: [] }], /no acceptance criteria/],
    [[a, { ...b, criteria: ["AC4", "AC5"] }], /no sub-task covers AC6/],
  ]) {
    assert.match(validateSlices(raw, criteria(6), FILES).problem, problem);
  }
});

test("the spend a person approves: each part at most a run's cap, together at most $100 or one run", () => {
  assert.deepEqual(splitCaps(25, 2), { total: 50, slice: 25 });
  assert.deepEqual(splitCaps(25, 8), { total: 100, slice: 12.5 });
  assert.deepEqual(splitCaps(150, 3), { total: 150, slice: 50 });
  assert.deepEqual(splitCaps(null, 3), { total: 100, slice: 33.33 });
});

test("a large repository's listing is folded into directories, and says so when it is cut", () => {
  const files = Array.from({ length: 400 }, (_, i) => `packages/p${i % 4}/src/f${i}.ts`);
  assert.equal(listingForPrompt(files, 10), [0, 1, 2, 3].map((p) => `packages/p${p}/src/ (100 files)`).join("\n"));
  assert.match(splitUserPrompt({ title: "t", description: "d", acceptanceCriteria: [] }, ["a"], true), /larger than this list/);
});

/** A repository, a six-criterion issue and its run, with the intake stages wired to a scripted planner. */
async function withSplit(fn, { answer = { split: true, reason: "The readers share nothing", slices: SLICES }, task = {}, runFields = {}, files = FILES, config = {}, wire = true } = {}) {
  await withBatchDb(async (db) => {
    const { pool, enqueuer } = db;
    const repository = await upsertRepository(pool, {
      ...REPO,
      defaultBranch: "trunk",
      cloneUrl: "https://github.com/acme/importers.git",
      githubInstallationId: 42,
    });
    const stored = await insertEngineeringTask(pool, {
      repositoryId: repository.id,
      sourceType: "github_issue",
      sourceReference: "acme/importers#7",
      title: "Stream both readers",
      description: "Both readers load the whole file.",
      acceptanceCriteria: criteria(6),
      riskLevel: "medium",
      priority: null,
      status: "OPEN",
      ...task,
    });
    const run = await insertEngineeringRun(pool, { taskId: stored.id, spendCapUsd: 25, wallClockCapSeconds: 7200, ...runFields });
    const fake = join(tempDir("split"), "split.json");
    writeFileSync(fake, typeof answer === "string" ? answer : JSON.stringify(answer));
    const github = new FakeGitHubClient({
      repositories: [{ ...REPO, defaultBranch: "trunk", issues: [{ number: 7 }], ...(files ? { files: { trunk: files } } : {}) }],
    });
    const deps = {
      pool,
      github,
      ...(wire ? { startRun: enqueuer.startRun } : {}),
      config: {
        makerModel: "gpt-5-codex",
        makerVendor: "openai",
        checkerModels: { endpoints: [], maker: { vendor: "openai", model: "gpt-5-codex" }, fakes: { split: fake } },
        ...config,
      },
    };
    const provider = new FakeWorkflowProvider({ store: new PostgresRunStateStore(pool) });
    for (const handler of createIntakeHandlers(deps)) provider.register(handler);
    await provider.start();
    const tick = async () => {
      await provider.startRun(run.id);
      await provider.drain();
    };
    try {
      await tick();
      await fn({
        ...db,
        provider,
        github,
        tick,
        runId: run.id,
        taskId: stored.id,
        run: () => getEngineeringRun(pool, run.id),
        task: () => getEngineeringTask(pool, stored.id),
        comments: () => github.commentsOn(REPO, 7).map((c) => c.body),
        batches: async () => (await pool.query("select id from batch")).rows.map((r) => r.id),
      });
    } finally {
      await provider.stop();
    }
  });
}

test("a big issue: the split is proposed on the issue, waits, and nothing exists until it is approved", { skip }, async () => {
  await withSplit(async (h) => {
    assert.equal((await h.run()).status, "WAITING_FOR_APPROVAL");
    const { splitPlan } = await h.task();
    assert.equal(splitPlan.state, "proposed");
    assert.equal(splitPlan.runId, h.runId);
    assert.deepEqual(await h.batches(), []);
    const [comment, ...more] = h.comments();
    assert.equal(more.length, 0);
    assert.match(comment, /approval needed before anything runs/);
    assert.match(comment, /Owns `src\/csv\/`, `test\/csv\.test\.js`/);
    assert.match(comment, /at most \$25 for each sub-task and \$50 in total/);
    assert.match(comment, /the author's own, word for word/);
    await h.tick();
    assert.equal(h.comments().length, 1, "a redelivered step asks once");
    const report = await assembleRunReport(h.pool, h.runId);
    assert.equal(report.split.state, "proposed");
    assert.match(renderRunReport(report), /2 sub-tasks proposed by .*waiting for approval/);
  });
});

test("approved: one batch, a run per sub-task with its own paths and criteria, and the parent ends as split", { skip }, async () => {
  await withSplit(
    async (h) => {
      await h.provider.signal(h.runId, { type: "approval_granted", actor: "octocat" });
      await h.provider.drain();
      const parent = await h.run();
      assert.equal(parent.status, "CANCELLED");
      assert.equal(parent.stopReason, "split");
      const [batchId, ...others] = await h.batches();
      assert.equal(others.length, 0);
      const batch = await getBatch(h.pool, h.orgId, batchId);
      assert.equal(batch.parentTaskId, h.taskId);
      assert.equal(batch.batchSpendCapUsd, 50);
      const children = await batchTasks(h.pool, batchId);
      assert.deepEqual(h.enqueued.toSorted(), children.map((c) => c.run_id).toSorted());
      assert.deepEqual(children.map((c) => c.acceptance_criteria.map((a) => a.text)), [
        ["outcome 1", "outcome 2", "outcome 3"],
        ["outcome 3", "outcome 4", "outcome 5", "outcome 6"],
      ]);
      const first = await getEngineeringTask(h.pool, children[0].id);
      assert.deepEqual(first.ownedPaths, ["src/csv/", "test/csv.test.js"]);
      assert.equal(first.splitMode, "never", "a sub-task is never split again");
      assert.equal(first.criteriaProvenance, "extracted");
      assert.equal(first.modelOverride.maker.model, "gpt-5.6");
      assert.match(first.description, /sub-task 1 of 2 of "Stream both readers"/);
      assert.match(first.description, /- XML reader \(owns src\/xml\/, test\/xml\.test\.js\)/);
      assert.equal(Number(children[0].spend_cap_usd), 25);
      assert.match(h.comments().at(-1), /Split into 2 sub-tasks\*\*, approved by octocat/);
      assert.match(renderRunReport(await assembleRunReport(h.pool, h.runId)), /2 sub-tasks, approved by octocat/);
      await h.tick();
      assert.equal((await h.batches()).length, 1);
    },
    { task: { modelOverride: { maker: { vendor: "openai", model: "gpt-5.6" } } } },
  );
});

test("an approval that crashed after making the batch, or arrives twice at once, still means one batch", { skip }, async () => {
  await withSplit(
    async (h) => {
      const approval = { at: new Date(), by: "octocat" };
      const plans = await Promise.all([1, 2, 3].map(() => approveSplit(h.pool, h.runId, approval, null)));
      assert.equal(new Set(plans.map((p) => p.batchId)).size, 1);
      assert.equal((await h.batches()).length, 1);
      assert.equal((await h.run()).status, "WAITING_FOR_APPROVAL", "as after a crash between the batch and the transition");
      await h.tick();
      assert.equal((await h.run()).stopReason, "split");
      assert.equal((await h.batches()).length, 1);
      assert.equal((await batchTasks(h.pool, plans[0].batchId)).length, 0);
      await dispatchOrganization(h.pool, h.orgId, h.enqueuer);
      assert.equal((await batchTasks(h.pool, plans[0].batchId)).length, 2, "the batch dispatcher picks the sub-tasks up");
    },
    { wire: false },
  );
});

test("criteria the model wrote are approved with the split, and stay on record as the model's", { skip }, async () => {
  const slices = SLICES.map((s, i) => ({ ...s, criteria: [`reader ${i} streams`] }));
  await withSplit(
    async (h) => {
      assert.match(h.comments()[0], /Approving the split approves them/);
      await h.provider.signal(h.runId, { type: "approval_granted", actor: "octocat" });
      await h.provider.drain();
      const [child] = await batchTasks(h.pool, (await h.batches())[0]);
      const task = await getEngineeringTask(h.pool, child.id);
      assert.deepEqual(task.acceptanceCriteria.map((c) => c.text), ["reader 0 streams"]);
      assert.equal(task.criteriaProvenance, "generated");
      assert.equal(task.criteriaApprovedBy, "octocat");
      assert.ok(task.criteriaApprovedAt instanceof Date);
      assert.ok(task.criteriaGeneratedBy);
    },
    { answer: { split: true, reason: "", slices }, task: { acceptanceCriteria: [], description: "x".repeat(4_000) } },
  );
});

test("whatever stops a split, the task runs whole and the reason is kept", { skip }, async () => {
  for (const [options, reason] of [
    [{ answer: { split: false, reason: "one change" } }, /^one change$/],
    [{ answer: { split: true, slices: [SLICES[0]] } }, /not usable: it has fewer than two/],
    [{ answer: '"nonsense"' }, /could not be read/],
    [{ files: null }, /no split could be planned/],
    [{ config: { checkerModels: { endpoints: [], maker: { vendor: "openai", model: "gpt-5-codex" } } } }, /no split could be planned/],
  ]) {
    await withSplit(async (h) => {
      assert.notEqual((await h.run()).status, "WAITING_FOR_APPROVAL");
      const { splitPlan } = await h.task();
      assert.equal(splitPlan.state, "not_split");
      assert.match(splitPlan.reason, reason);
      assert.deepEqual(h.comments(), []);
      const moves = (await h.pool.query("select to_state from run_state_transition where engineering_run_id = $1", [h.runId])).rows;
      assert.ok(moves.some((m) => m.to_state === "PROVISIONING"));
      assert.equal((await assembleRunReport(h.pool, h.runId)).split, null);
    }, options);
  }
});

test("switched off, or split: never, the planner is not asked and files are not listed", { skip }, async () => {
  for (const options of [{ config: { taskSplit: false } }, { task: { splitMode: "never" } }]) {
    await withSplit(async (h) => {
      assert.equal((await h.task()).splitPlan, null);
      assert.ok(!h.github.calls.some((c) => c.type === "listFiles"));
    }, options);
  }
});

test("a follow-up run on an open pull request is never split", { skip }, async () => {
  const followUp = { followsRunId: "00000000-0000-4000-8000-000000000001", branchRunId: "00000000-0000-4000-8000-000000000001", pullNumber: 9, baseSha: null, notes: null, requestedBy: "jyo" };
  await withSplit(async (h) => {
    assert.equal((await h.task()).splitPlan, null);
    assert.ok(!h.github.calls.some((c) => c.type === "listFiles"));
  }, { runFields: { followUp } });
});

test("declined or left too long: cancelled, nothing created, and a fresh run takes the task whole", { skip }, async () => {
  await withSplit(async (h) => {
    await h.provider.signal(h.runId, { type: "approval_denied", actor: "octocat" });
    await h.provider.drain();
    assert.equal((await h.run()).status, "CANCELLED");
    assert.match(h.comments().at(-1), /octocat declined the proposed split/);
    assert.deepEqual(await h.batches(), []);
    assert.equal(shouldConsiderSplit(await h.task()), false);
  });
  await withSplit(
    async (h) => {
      const run = await h.run();
      assert.equal(run.status, "CANCELLED");
      assert.equal(run.stopReason, "approval_expired");
      assert.match(h.comments().at(-1), /the proposed split went unapproved/);
      assert.deepEqual(await h.batches(), []);
    },
    { config: { approvalDeadlineSeconds: 0.000001 } },
  );
});

test("Slack and Jira ask for the split, and say when it started", () => {
  const plan = { state: "proposed", runId: "r1", slices: [{}, {}] };
  const wait = { kind: "state", state: "WAITING_FOR_APPROVAL", reason: null };
  const done = { kind: "state", state: "CANCELLED", reason: "x" };
  const facts = { consoleUrl: "https://c.example", pullRequestUrl: null };
  const run = { id: "r1", prNumber: null };
  assert.match(slackOutcomeMessage({ title: "T", splitPlan: plan }, run, wait, facts), /into 2 sub-tasks.*`windkeel approve r1`/);
  const approved = { title: "T", splitPlan: { ...plan, state: "approved" } };
  assert.match(slackOutcomeMessage(approved, run, done, facts), /split this into 2 sub-tasks/);
  assert.equal(splitNotice(approved, "another-run", "CANCELLED"), null, "a later run of the task is not the split");
  const jira = (state, split) => JSON.stringify(jiraOutcomeComment({ runId: "r1", transitionId: "t", state, reason: null, runUrl: null, prUrl: null, split }));
  assert.match(jira("WAITING_FOR_APPROVAL", "S"), /waiting for approval/);
  assert.match(jira("CANCELLED", "S"), /split this task/);
  assert.doesNotMatch(jira("CANCELLED", null), /split/);
});

test("the approval comment names every sub-task", () => {
  const body = splitApprovalComment(
    { state: "proposed", runId: "r", reason: "", generatedBy: "a/b", criteriaWrittenByModel: false, slices: validateSlices(SLICES, criteria(6), FILES).slices, totalSpendCapUsd: 50, sliceSpendCapUsd: 12.5 },
    "DEADLINE",
  );
  for (const part of ["### 1. CSV reader", "### 2. XML reader", "$12.50", "/windkeel approve", "/windkeel cancel", "DEADLINE"]) assert.ok(body.includes(part), part);
});
