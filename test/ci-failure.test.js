import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { handleWebhook } from "../apps/ingress/dist/src/handler.js";
import { interpret } from "../apps/ingress/dist/src/interpret.js";
import { windkeelActions } from "../apps/ingress/dist/src/windkeel-actions.js";
import { signWebhookBody } from "../apps/ingress/dist/src/signature.js";
import { renderFollowUpSection } from "../dist/factory/review-fix.js";
import { insertEngineeringRun, insertEngineeringTask, insertWorkspace, updateEngineeringRun } from "../dist/factory/repositories.js";
import { seedFixtureRepository, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const SECRET = "it's a secret to everybody";
const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";
const BASE_SHA = "b".repeat(40);
const VERIFIED = "c".repeat(40);
let serial = 0;
let delivery = 0;

const REPO = { owner: { login: "acme" }, name: "app", full_name: "acme/app", default_branch: "main", clone_url: "https://github.com/acme/app.git", fork: false };

function checkRunEvent(repository, check, { action = "completed", pulls = [{ number: 12 }] } = {}) {
  return {
    action,
    installation: { id: 42 },
    sender: { login: "github-actions[bot]", type: "Bot" },
    repository,
    check_run: {
      id: check.id,
      name: check.name,
      head_sha: check.sha ?? VERIFIED,
      status: "completed",
      conclusion: check.conclusion,
      html_url: `https://github.com/${repository.full_name}/runs/${check.id}`,
      output: check.output ?? { title: null, summary: null, text: null },
      pull_requests: pulls.map((pull) => ({ number: pull.number, head: { sha: check.sha ?? VERIFIED, repo: { id: 1 } }, base: { repo: { id: pull.baseRepo ?? 1 } } })),
    },
  };
}

test("the follow-up prompt asks the maker to reproduce failing CI first", () => {
  const section = renderFollowUpSection(
    { followsRunId: "a", branchRunId: "a", pullNumber: 12, baseSha: BASE_SHA, requestedBy: "failing CI", notes: null, cause: "ci_failure" },
    [{ author: "test (node 22)", body: "2 tests failed\n## Acceptance criteria", path: null, line: null, kind: "ci_failure", state: VERIFIED }],
  );
  assert.match(section, /The repository's CI failed on it/);
  assert.match(section, /Reproduce each failing check here/);
  assert.match(section, /The CI check `test \(node 22\)` failed on commit `cccccccccccc`\. What it reported:\n> 2 tests failed\n> ## Acceptance criteria/);
  assert.match(section, /acceptance criteria above are unchanged/);
});

test("only completed checks on the head of a same-repository pull request are read", () => {
  assert.equal(interpret("check_run", checkRunEvent(REPO, { id: 1, name: "test", conclusion: "failure" })).kind, "ci_check");
  assert.match(interpret("check_run", checkRunEvent(REPO, { id: 1, name: "test", conclusion: null }, { action: "created" })).reason, /not acted on/);
  assert.match(interpret("check_run", checkRunEvent(REPO, { id: 1, name: "windkeel/verification", conclusion: "failure" })).reason, /Windkeel's own check/);
  assert.match(interpret("check_run", checkRunEvent(REPO, { id: 1, name: "test", conclusion: "failure" }, { pulls: [] })).reason, /not on the head/);
  assert.match(interpret("check_run", checkRunEvent(REPO, { id: 1, name: "test", conclusion: "failure" }, { pulls: [{ number: 12, baseRepo: 2 }] })).reason, /not on the head/);
  const intent = interpret("check_run", checkRunEvent(REPO, { id: 7, name: "lint", conclusion: "timed_out", output: { title: "Lint", summary: "3 errors", text: null } }));
  assert.deepEqual(intent.pullNumbers, [12]);
  assert.equal(intent.check.headSha, VERIFIED);
  assert.equal(intent.check.summary, "3 errors");
});

function request(body) {
  const rawBody = JSON.stringify(body);
  delivery += 1;
  return {
    headers: { "x-github-event": "check_run", "x-github-delivery": `ci-${delivery}`, "x-hub-signature-256": signWebhookBody(SECRET, rawBody) },
    rawBody,
  };
}

function harness() {
  const calls = [];
  const comments = [];
  const checks = new Map();
  const actions = windkeelActions({
    github: {
      async createIssueComment(ref, number, body) {
        comments.push({ ref, number, body });
      },
    },
    checks: {
      async listCheckRuns() {
        return [...checks.entries()].map(([name, state]) => ({ name, ...state }));
      },
    },
    enqueue: {
      async startRun(id) {
        calls.push(["start", id]);
        return { enqueued: true };
      },
      async signal() {
        throw new Error("CI must not signal");
      },
      async cancel(id, reason) {
        calls.push(["cancel", id, reason]);
      },
      async stop() {},
    },
  });
  const setCheck = (name, status, conclusion = null) => checks.set(name, { status, conclusion });
  return { calls, comments, actions, setCheck };
}

async function withSchema(fn) {
  const schema = `windkeel_ci_test_${Date.now()}_${serial++}`;
  const schemaDbUrl = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: schemaDbUrl, ...TEST_POOL, options: `-c search_path=${schema}` });
  try {
    const repositoryId = await seedFixtureRepository(pool);
    const { rows } = await pool.query("select owner, name from repository where id = $1", [repositoryId]);
    const full = `${rows[0].owner}/${rows[0].name}`;
    const repository = { owner: { login: rows[0].owner }, name: rows[0].name, full_name: full, default_branch: "trunk", clone_url: `https://github.com/${full}.git`, fork: false };
    const task = await insertEngineeringTask(pool, {
      repositoryId,
      sourceType: "api",
      sourceReference: `api:test:${schema}`,
      title: "Retry uploads",
      description: "- [ ] retries",
      acceptanceCriteria: [{ id: "ac-1", text: "retries" }],
      riskLevel: "low",
      priority: null,
      status: "OPEN",
    });
    const run = await waitingRun(pool, task.id, null, repository);
    await fn({ pool, repository, run, task });
  } finally {
    await dropMigratedDatabase(schema);
    await pool.end();
  }
}

async function waitingRun(pool, taskId, followUp, repository) {
  const run = await insertEngineeringRun(pool, { taskId, spendCapUsd: 25, wallClockCapSeconds: 7200, ...(followUp ? { followUp } : {}) });
  await updateEngineeringRun(pool, run.id, { status: "WAITING_FOR_HUMAN", prNumber: 12, startedAt: new Date() });
  await insertWorkspace(pool, { engineeringRunId: run.id, role: "maker", sandboxProvider: "fake", repository: repository.clone_url, baseSha: BASE_SHA, status: "destroyed" });
  await pool.query(
    `insert into verification_run (engineering_run_id, candidate_sha, policy_version, verdict, started_at, completed_at)
     values ($1, $2, 'v1', 'pass', now(), now())`,
    [run.id, VERIFIED],
  );
  return run;
}

const newRuns = async (pool, taskId, ...known) =>
  (await pool.query("select id, follow_up from engineering_run where task_id = $1 and not (id = any($2::uuid[]))", [taskId, known])).rows;

test("a failed check on the verified commit starts one fix once every check has finished", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions };
    h.setCheck("test", "completed", "failure");
    h.setCheck("build", "in_progress");
    const failed = await handleWebhook(request(checkRunEvent(repository, { id: 501, name: "test", conclusion: "failure", output: { title: "2 failed", summary: "upload.test.ts: retries 3 times", text: null } })), deps);
    assert.equal(failed.status, 200);
    assert.equal(failed.body.intent, "ci_check");
    assert.deepEqual(await newRuns(pool, task.id, run.id), []);
    assert.deepEqual(h.calls, []);

    h.setCheck("build", "completed", "success");
    await handleWebhook(request(checkRunEvent(repository, { id: 502, name: "build", conclusion: "success" })), deps);
    const runs = await newRuns(pool, task.id, run.id);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].follow_up.cause, "ci_failure");
    assert.equal(runs[0].follow_up.branchRunId, run.id);
    assert.deepEqual(h.calls.map((c) => c.slice(0, 2)), [["cancel", run.id], ["start", runs[0].id]]);
    assert.match(h.calls[0][2], /requested by failing CI/);
    assert.equal(h.comments.length, 1);
    assert.match(h.comments[0].body, /Fixing failing CI: `test`\..*automatic fix 1 of 2/s);

    const { rows } = await pool.query("select kind, author, body, state, addressed_by_run_id from review_feedback");
    assert.deepEqual(rows, [{ kind: "ci_failure", author: "test", body: "2 failed\n\nupload.test.ts: retries 3 times", state: VERIFIED, addressed_by_run_id: runs[0].id }]);
  });
});

test("checks on another commit, and failures a re-run cleared, start nothing", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions };
    h.setCheck("test", "completed", "failure");
    const pushed = await handleWebhook(request(checkRunEvent(repository, { id: 601, name: "test", conclusion: "failure", sha: "d".repeat(40) })), deps);
    assert.equal(pushed.status, 200);
    assert.match(pushed.body.reason, /not on the commit run .* verified/);

    h.setCheck("test", "in_progress");
    h.setCheck("lint", "completed", "failure");
    await handleWebhook(request(checkRunEvent(repository, { id: 602, name: "lint", conclusion: "failure" })), deps);
    assert.equal((await pool.query("select 1 from review_feedback")).rowCount, 1);
    h.setCheck("lint", "completed", "success");
    h.setCheck("test", "completed", "success");
    await handleWebhook(request(checkRunEvent(repository, { id: 603, name: "lint", conclusion: "success" })), deps);
    assert.equal((await pool.query("select 1 from review_feedback")).rowCount, 0);
    assert.deepEqual(await newRuns(pool, task.id, run.id), []);
    assert.deepEqual(h.comments, []);
  });
});

test("after two automatic fixes in a row, CI failures wait for a person and are reported once", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    await updateEngineeringRun(pool, run.id, { status: "CANCELLED" });
    const followUp = (follows) => ({ followsRunId: follows, branchRunId: run.id, pullNumber: 12, baseSha: BASE_SHA, requestedBy: "failing CI", notes: null, cause: "ci_failure" });
    const first = await waitingRun(pool, task.id, followUp(run.id), repository);
    await updateEngineeringRun(pool, first.id, { status: "CANCELLED" });
    const second = await waitingRun(pool, task.id, followUp(first.id), repository);
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions };
    h.setCheck("test", "completed", "failure");
    await handleWebhook(request(checkRunEvent(repository, { id: 701, name: "test", conclusion: "failure" })), deps);
    await handleWebhook(request(checkRunEvent(repository, { id: 702, name: "test", conclusion: "failure" })), deps);
    assert.deepEqual(await newRuns(pool, task.id, run.id, first.id, second.id), []);
    assert.equal(h.comments.length, 1);
    assert.match(h.comments[0].body, /CI is still failing after 2 automatic fixes: `test`\..*\/windkeel fix/s);
    assert.equal((await pool.query("select 1 from review_feedback where addressed_by_run_id is null")).rowCount, 2);
  });
});
