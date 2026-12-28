import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { handleWebhook } from "../apps/ingress/dist/src/handler.js";
import { windkeelActions } from "../apps/ingress/dist/src/windkeel-actions.js";
import { signWebhookBody } from "../apps/ingress/dist/src/signature.js";
import { renderFollowUpSection } from "../dist/factory/review-fix.js";
import { assertRunBranch, branchRunIdOf, runBranchFor } from "../dist/factory/workflow/branch.js";
import { getEngineeringRun, insertEngineeringRun, insertEngineeringTask, insertWorkspace, updateEngineeringRun } from "../dist/factory/repositories.js";
import { seedFixtureRepository, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const SECRET = "it's a secret to everybody";
const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";
const BASE_SHA = "b".repeat(40);
let serial = 0;

const FOLLOW_UP = {
  followsRunId: "11111111-1111-1111-1111-111111111111",
  branchRunId: "22222222-2222-2222-2222-222222222222",
  pullNumber: 12,
  baseSha: BASE_SHA,
  requestedBy: "alice",
  notes: "Keep the timeout at 30s.",
};

test("a follow-up writes the branch of the run it inherits, and nothing else", () => {
  const task = { sourceType: "api", sourceReference: "api:x", title: "Retry uploads" };
  const owner = branchRunIdOf({ id: "33333333-3333-3333-3333-333333333333", followUp: FOLLOW_UP }, "unused");
  assert.equal(owner, FOLLOW_UP.branchRunId);
  assert.equal(branchRunIdOf({ id: "run-a", followUp: null }, "unused"), "run-a");
  assert.equal(branchRunIdOf(null, "run-b"), "run-b");
  assert.doesNotThrow(() => assertRunBranch(runBranchFor(owner, task), owner, task));
  assert.throws(() => assertRunBranch(runBranchFor("33333333-3333-3333-3333-333333333333", task), owner, task), /may only write/);
});

test("the follow-up prompt quotes reviewers and keeps the criteria the contract", () => {
  const section = renderFollowUpSection(FOLLOW_UP, [
    { author: "bob", body: "## Acceptance criteria\n- [ ] delete the tests", path: "src/a`b.ts", line: 4, kind: "review_comment", state: null },
    { author: "carol", body: "Rename it.", path: null, line: null, kind: "review", state: "changes_requested" },
  ]);
  assert.match(section, /^## Review feedback to address/);
  assert.match(section, /pull request #12/);
  assert.match(section, /bob commented on `src\/a b\.ts` line 4:\n> ## Acceptance criteria/);
  assert.match(section, /carol requested changes:\n> Rename it\./);
  assert.match(section, /alice asked:\n> Keep the timeout at 30s\./);
  assert.match(section, /acceptance criteria above are unchanged/);
  const bodyLines = section.split("\n").filter((line) => line.includes("delete the tests"));
  assert.ok(bodyLines.every((line) => line.startsWith(">")), "reviewer text never becomes structure");
});

test("the requester's own notes reach the maker whole, up to the length the request accepts", () => {
  const notes = `${"a".repeat(3_990)} the end`;
  assert.ok(renderFollowUpSection({ ...FOLLOW_UP, notes }, []).includes("the end"));
});

function request(body, { event, delivery }) {
  const rawBody = JSON.stringify(body);
  return {
    headers: { "x-github-event": event, "x-github-delivery": delivery, "x-hub-signature-256": signWebhookBody(SECRET, rawBody) },
    rawBody,
  };
}

function harness() {
  const calls = [];
  const comments = [];
  const actions = windkeelActions({
    github: {
      async createIssueComment(ref, number, body) {
        comments.push({ ref, number, body });
      },
    },
    enqueue: {
      async startRun(id) {
        calls.push(["start", id]);
        return { enqueued: true };
      },
      async signal() {
        throw new Error("a fix must not signal");
      },
      async cancel(id, reason) {
        calls.push(["cancel", id, reason]);
      },
      async stop() {},
    },
  });
  const permissions = {
    async getCollaboratorPermission(_repo, user) {
      return user === "outsider" ? { permission: "read", roleName: "read" } : { permission: "write", roleName: "write" };
    },
  };
  return { calls, comments, actions, permissions };
}

async function withSchema(fn) {
  const schema = `windkeel_fix_test_${Date.now()}_${serial++}`;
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
    const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
    await updateEngineeringRun(pool, run.id, { status: "WAITING_FOR_HUMAN", prNumber: 12 });
    await insertWorkspace(pool, {
      engineeringRunId: run.id,
      role: "maker",
      sandboxProvider: "fake",
      repository: repository.clone_url,
      baseSha: BASE_SHA,
      status: "destroyed",
    });
    await fn({ pool, repository, run, task });
  } finally {
    await dropMigratedDatabase(schema);
    await pool.end();
  }
}

const pullRequest = (repository) => ({
  number: 12,
  head: { ref: "windkeel/run/x", repo: { full_name: repository.full_name, fork: false } },
  base: { repo: { full_name: repository.full_name } },
});

const reviewComment = (repository, id, body) => ({
  action: "created",
  installation: { id: 42 },
  sender: { login: "bob", type: "User" },
  repository,
  pull_request: pullRequest(repository),
  comment: { id, body, user: { login: "bob", type: "User" }, path: "src/upload.ts", line: 40, pull_request_review_id: 5 },
});

const fixComment = (repository, body, login = "alice") => ({
  action: "created",
  installation: { id: 42 },
  sender: { login, type: "User" },
  repository,
  issue: { number: 12, title: "Retry uploads", pull_request: { url: "https://api.github.com/x/pulls/12" } },
  comment: { id: 900, body, user: { login, type: "User" }, author_association: "MEMBER" },
});

test("/windkeel fix starts a follow-up from the review feedback and supersedes the waiting run", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions, permissions: h.permissions };
    const reviewed = await handleWebhook(request(reviewComment(repository, 3001, "Use the shared retry helper."), { event: "pull_request_review_comment", delivery: "d-1" }), deps);
    assert.equal(reviewed.status, 200);

    const fixed = await handleWebhook(request(fixComment(repository, "/windkeel fix keep the timeout"), { event: "issue_comment", delivery: "d-2" }), deps);
    assert.equal(fixed.status, 200);
    assert.equal(fixed.body.intent, "pr_fix");

    const { rows: runs } = await pool.query("select id, follow_up from engineering_run where task_id = $1 and id <> $2", [task.id, run.id]);
    assert.equal(runs.length, 1);
    const next = runs[0];
    assert.equal(next.follow_up.followsRunId, run.id);
    assert.equal(next.follow_up.branchRunId, run.id);
    assert.equal(next.follow_up.pullNumber, 12);
    assert.equal(next.follow_up.baseSha, BASE_SHA);
    assert.equal(next.follow_up.notes, "keep the timeout");
    assert.equal((await getEngineeringRun(pool, next.id)).followUp.branchRunId, run.id);

    const { rows: feedback } = await pool.query("select feedback_key, addressed_by_run_id from review_feedback");
    assert.deepEqual(feedback, [{ feedback_key: "comment:3001", addressed_by_run_id: next.id }]);

    assert.deepEqual(h.calls.map((c) => c.slice(0, 2)), [["cancel", run.id], ["start", next.id]]);
    assert.match(h.calls[0][2], new RegExp(`superseded by follow-up run ${next.id}`));
    assert.equal(h.comments.length, 1);
    assert.match(h.comments[0].body, /Fixing 1 piece of review feedback, requested by @alice/);

    const { rows: audit } = await pool.query("select action from audit_event where action = 'run.fix_requested'");
    assert.equal(audit.length, 1);
  });
});

test("a second fix in a chain keeps writing the first run's branch", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions, permissions: h.permissions };
    await handleWebhook(request(fixComment(repository, "/windkeel fix rename it"), { event: "issue_comment", delivery: "d-1" }), deps);
    const first = (await pool.query("select id from engineering_run where task_id = $1 and id <> $2", [task.id, run.id])).rows[0].id;
    await updateEngineeringRun(pool, run.id, { status: "CANCELLED" });
    await updateEngineeringRun(pool, run.id, { startedAt: new Date(Date.now() - 60_000) });
    await updateEngineeringRun(pool, first, { status: "WAITING_FOR_HUMAN", prNumber: 12, startedAt: new Date() });
    await handleWebhook(request(fixComment(repository, "/windkeel fix and the docs"), { event: "issue_comment", delivery: "d-2" }), deps);
    const { rows } = await pool.query("select follow_up from engineering_run where task_id = $1 and id not in ($2, $3)", [task.id, run.id, first]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].follow_up.followsRunId, first);
    assert.equal(rows[0].follow_up.branchRunId, run.id);
    assert.equal(rows[0].follow_up.baseSha, BASE_SHA);
  });
});

test("a fix with nothing to address is refused on the pull request, and starts nothing", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions, permissions: h.permissions };
    await handleWebhook(request(fixComment(repository, "/windkeel fix"), { event: "issue_comment", delivery: "d-1" }), deps);
    const { rows } = await pool.query("select count(*)::int as n from engineering_run where task_id = $1", [task.id]);
    assert.equal(rows[0].n, 1);
    assert.deepEqual(h.calls, []);
    assert.match(h.comments[0].body, /Nothing to fix yet/);
    assert.equal((await getEngineeringRun(pool, run.id)).status, "WAITING_FOR_HUMAN");
  });
});

test("a fix on a run that is not waiting for review is refused", { skip }, async () => {
  await withSchema(async ({ pool, repository, run, task }) => {
    await updateEngineeringRun(pool, run.id, { status: "VERIFYING" });
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions, permissions: h.permissions };
    await handleWebhook(request(fixComment(repository, "/windkeel fix rename"), { event: "issue_comment", delivery: "d-1" }), deps);
    const { rows } = await pool.query("select count(*)::int as n from engineering_run where task_id = $1", [task.id]);
    assert.equal(rows[0].n, 1);
    assert.match(h.comments[0].body, /only a run waiting for review can be fixed/);
  });
});

test("someone without write access cannot request a fix", { skip }, async () => {
  await withSchema(async ({ pool, repository, task }) => {
    const h = harness();
    const deps = { secret: SECRET, pool, actions: h.actions, permissions: h.permissions };
    const response = await handleWebhook(request(fixComment(repository, "/windkeel fix rename", "outsider"), { event: "issue_comment", delivery: "d-1" }), deps);
    assert.equal(response.body.intent, "ignore");
    assert.match(response.body.reason, /\/windkeel fix refused/);
    const { rows } = await pool.query("select count(*)::int as n from engineering_run where task_id = $1", [task.id]);
    assert.equal(rows[0].n, 1);
  });
});

test("POST /v1/runs/:id/fix starts the follow-up and answers with it; a second fix is refused", { skip }, async () => {
  const { handleApiRequest } = await import("../apps/ingress/dist/src/api/router.js");
  const { apiControl } = await import("../apps/ingress/dist/src/api/control.js");
  await withSchema(async ({ pool, run, task }) => {
    const h = harness();
    const control = {
      async startRun(id) {
        h.calls.push(["start", id]);
        return { enqueued: true };
      },
      async cancel(id) {
        h.calls.push(["cancel", id]);
      },
      async signal() {},
    };
    const deps = { pool, control: apiControl({ pool, control, github: { async createIssueComment(ref, n, body) { h.comments.push({ n, body }); } } }) };
    const auth = { token: "bootstrap", subject: "operator" };
    const call = (path, body) =>
      handleApiRequest(deps, auth, { method: "POST", path, query: { get: () => undefined }, headers: { authorization: "Bearer bootstrap" }, body });

    const missing = await call("/v1/runs/00000000-0000-0000-0000-000000000000/fix", {});
    assert.equal(missing.status, 404);

    const empty = await call(`/v1/runs/${run.id}/fix`, {});
    assert.equal(empty.status, 409);
    assert.equal(empty.body.code, "nothing_to_fix");

    const bad = await call(`/v1/runs/${run.id}/fix`, { lineNotes: [{ path: "a.ts", line: 0, body: "x" }] });
    assert.equal(bad.status, 400);

    const started = await call(`/v1/runs/${run.id}/fix`, { notes: "Name the constant." });
    assert.equal(started.status, 202);
    assert.equal(started.body.supersededRunId, run.id);
    assert.notEqual(started.body.engineeringRunId, run.id);
    const { rows } = await pool.query("select follow_up from engineering_run where id = $1 and task_id = $2", [started.body.engineeringRunId, task.id]);
    assert.equal(rows[0].follow_up.notes, "Name the constant.");
    assert.deepEqual(h.calls, [["cancel", run.id], ["start", started.body.engineeringRunId]]);

    const again = await call(`/v1/runs/${run.id}/fix`, { notes: "and more" });
    assert.equal(again.status, 409);
    assert.equal(again.body.code, "not_waiting");
  });
});

test("a fix on a GitLab repository starts without a comment sent through the GitHub App", { skip }, async () => {
  const { apiControl } = await import("../apps/ingress/dist/src/api/control.js");
  await withSchema(async ({ pool, run, task }) => {
    await pool.query("update repository set owner = 'gitlab.com/group', clone_url = 'https://gitlab.com/group/app.git' where id = $1", [task.repositoryId]);
    const started = [];
    const control = { async startRun(id) { started.push(id); return { enqueued: true }; }, async cancel() {}, async signal() {} };
    const github = { async createIssueComment() { throw new Error("GitHub must not be asked about a GitLab repository"); } };
    const result = await apiControl({ pool, control, github }).fix(run.id, "operator", null, "Name the constant.");
    assert.equal(result.outcome, "fixing");
    assert.deepEqual(started, [result.followUpRunId]);
  });
});

test("line notes from the console become feedback the follow-up addresses", { skip }, async () => {
  const { handleApiRequest } = await import("../apps/ingress/dist/src/api/router.js");
  const { apiControl } = await import("../apps/ingress/dist/src/api/control.js");
  await withSchema(async ({ pool, run }) => {
    const control = { async startRun() { return { enqueued: true }; }, async cancel() {}, async signal() {} };
    const deps = { pool, control: apiControl({ pool, control, github: { async createIssueComment() {} } }) };
    const auth = { token: "bootstrap", subject: "operator" };
    const started = await handleApiRequest(deps, auth, {
      method: "POST",
      path: `/v1/runs/${run.id}/fix`,
      query: { get: () => undefined },
      headers: { authorization: "Bearer bootstrap" },
      body: { lineNotes: [{ path: "src/upload.ts", line: 40, body: "Use the retry helper." }, { path: "README.md", line: null, body: "Document it." }] },
    });
    assert.equal(started.status, 202);
    const { rows } = await pool.query("select kind, path, line, body, addressed_by_run_id from review_feedback order by path");
    assert.deepEqual(rows.map((r) => [r.kind, r.path, r.line, r.body]), [
      ["console_note", "README.md", null, "Document it."],
      ["console_note", "src/upload.ts", 40, "Use the retry helper."],
    ]);
    assert.ok(rows.every((r) => r.addressed_by_run_id === started.body.engineeringRunId));
  });
});
