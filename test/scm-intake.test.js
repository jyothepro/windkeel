/**
 * GitLab and Bitbucket webhooks (ADR-0051 §7): who may send one, what each event does, and that a
 * GitLab issue labelled `windkeel` becomes a run. The hosts are the in-memory ones from
 * `scm-fakes.js`; the connection is made through the API, so the secret is the one a person gets.
 */
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { handleApiRequest } from "../apps/ingress/dist/src/api/router.js";
import { generateSecretKeyPair } from "../dist/factory/secret-box.js";
import { FakeGitHubClient } from "../dist/github/fake.js";
import { createBitbucketIntakeSource } from "../dist/intake/bitbucket.js";
import { createTaskFromIntake } from "../dist/intake/create-task.js";
import { withTransaction } from "../dist/factory/db/transaction.js";
import { createGitLabIntakeSource } from "../dist/intake/gitlab.js";
import { runIntake } from "../dist/intake/pipeline.js";
import { applyScmIssueEvent } from "../dist/intake/scm-issue-event.js";
import { RoutedScmClient } from "../dist/scm/routed.js";
import { fakeBitbucket, fakeGitLab } from "./scm-fakes.js";
import { TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const skip = process.env.TEST_DATABASE_URL ? false : "TEST_DATABASE_URL not set";
const BOOTSTRAP = "test-bootstrap-token";
const SIGNING_KEY = "k".repeat(40);
const DANA = { username: "dana", access_level: 30, state: "active" };
const ISSUE = {
  iid: 7,
  title: "Retry uploads",
  description: "- [ ] an upload retries a 500 three times",
  state: "opened",
  labels: ["windkeel"],
  web_url: "https://gitlab.com/group/sub/project/-/issues/7",
  author: { username: "dana" },
};

let serial = 0;
async function withHost(provider, fn) {
  const schema = `windkeel_scm_intake_${Date.now()}_${serial++}`;
  const url = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: url, ...TEST_POOL, options: `-c search_path=${schema}` });
  try {
    const keys = generateSecretKeyPair();
    const host = provider === "gitlab" ? fakeGitLab({ members: [DANA], issues: { 7: { ...ISSUE } } }) : fakeBitbucket();
    const { state } = host;
    const deps = { pool, control: {}, secretPublicKey: keys.publicKey, webhookSigningKey: () => SIGNING_KEY, scmFetch: host.fetch };
    const [pushToken] = state.canPush;
    const connected = await handleApiRequest(deps, { token: BOOTSTRAP, subject: "operator" }, {
      method: "POST",
      path: "/v1/repositories/connections",
      query: { get: () => undefined },
      headers: { authorization: `Bearer ${BOOTSTRAP}` },
      body: {
        url: `https://${provider === "gitlab" ? state.host : "bitbucket.org"}/${state.path}`,
        apiToken: state.apiToken,
        pushToken,
        readToken: [...state.canRead].find((t) => !state.canPush.has(t)),
        intake: true,
      },
    });
    assert.equal(connected.status, 201, JSON.stringify(connected.body));
    const { connection, secret } = connected.body;
    const runs = { started: [], signals: [], cancelled: [] };
    const control = {
      startRun: async (id) => (runs.started.push(id), { enqueued: true }),
      signal: async (id, signal) => void runs.signals.push({ id, ...signal }),
      cancel: async (id, reason) => void runs.cancelled.push({ id, reason }),
    };
    const scm = new RoutedScmClient({ pool, github: new FakeGitHubClient(), privateKeys: () => [keys.privateKey], fetch: host.fetch });
    const outcomes = [];
    const apply = async (event) => {
      const outcome = await applyScmIssueEvent({ pool, scm, runs: control, log: () => {} }, event);
      outcomes.push(outcome);
      return outcome;
    };
    const create = provider === "gitlab" ? createGitLabIntakeSource : createBitbucketIntakeSource;
    const source = create({ control, startIssueEvent: apply, signingKey: () => SIGNING_KEY });
    let delivery = 0;
    const deliver = (event, payload, { id = `d-${++delivery}`, target = connection.id, key = secret } = {}) => {
      const rawBody = Buffer.from(JSON.stringify(payload));
      const headers =
        provider === "gitlab"
          ? { "x-gitlab-event": event, "x-gitlab-token": key, "idempotency-key": id }
          : { "x-event-key": event, "x-hub-signature": `sha256=${createHmac("sha256", key).update(rawBody).digest("hex")}`, "x-request-uuid": id };
      return runIntake(source, { headers, rawBody, target }, { pool, log: () => {} });
    };
    await fn({ pool, state, connection, secret, runs, outcomes, apply, deliver });
  } finally {
    await pool.end();
    await dropMigratedDatabase(schema);
  }
}

const label = (title) => ({ title });
const project = (state) => ({ id: state.projectId });
const labelled = (state, over = {}) => ({
  project: project(state),
  user: { username: "dana" },
  labels: [label("windkeel")],
  changes: { labels: { previous: [], current: [label("windkeel")] } },
  object_attributes: { iid: 7, action: "update", ...over },
});

async function seedPullRequest(pool, prNumber) {
  const { rows } = await pool.query("select id from engineering_run");
  await pool.query("update engineering_run set pr_number = $1", [prNumber]);
  return rows[0].id;
}

test("labelling a GitLab issue starts a run, and removing the label cancels it", { skip }, async () => {
  await withHost("gitlab", async ({ pool, state, deliver, runs, outcomes }) => {
    const answer = await deliver("Issue Hook", labelled(state), { id: "first" });
    assert.equal(answer.status, 200, JSON.stringify(answer.body));
    assert.equal(outcomes[0].intent, "create_task:started", JSON.stringify(outcomes));
    const { rows } = await pool.query("select source_type, source_reference, title from engineering_task");
    assert.deepEqual(rows, [{ source_type: "gitlab_issue", source_reference: "gitlab.com/group/sub/project#7", title: "Retry uploads" }]);
    assert.equal(runs.started.length, 1);
    assert.match(state.notes.issues[7][0].body, /Windkeel is on it/);

    assert.equal((await deliver("Issue Hook", labelled(state), { id: "first" })).body.duplicate, true);
    assert.equal(runs.started.length, 1, "a redelivery does nothing");
    const ledger = await pool.query("select intent, engineering_task_id is not null as tasked from intake_delivery");
    assert.deepEqual(ledger.rows, [{ intent: "create_task:started", tasked: true }]);

    state.issues[7].labels = [];
    await deliver("Issue Hook", {
      ...labelled(state),
      labels: [],
      changes: { labels: { previous: [label("windkeel")], current: [] } },
    });
    assert.deepEqual(runs.cancelled.map((c) => c.id), runs.started);
  });
});

test("an issue event that ran twice, or arrived late, leaves the state the issue is in", { skip }, async () => {
  await withHost("gitlab", async ({ state, connection, apply, runs }) => {
    const event = { connectionId: connection.id, deliveryKey: "x", issueNumber: 7, actor: "dana" };
    state.failNotes = true;
    await apply({ ...event, action: "labelled" });
    await apply({ ...event, action: "labelled" });
    assert.deepEqual(state.notes.issues[7], [], "the comment failed, and the run started anyway");
    assert.equal(new Set(runs.started).size, 1, "a retried step hands over the same run");
    assert.match((await apply({ ...event, action: "unlabelled" })).reason, /label is back/);
    state.issues[7].labels = [];
    assert.match((await apply({ ...event, action: "labelled" })).reason, /no longer on/);
    assert.deepEqual(runs.cancelled, []);
  });
});

test("only people with write access act through a GitLab issue", { skip }, async () => {
  await withHost("gitlab", async ({ pool, state, deliver, outcomes, runs }) => {
    state.members = [{ ...DANA, access_level: 20 }];
    await deliver("Issue Hook", labelled(state));
    assert.match(outcomes[0].reason, /not write/);
    assert.equal((await pool.query("select count(*)::int as n from engineering_task")).rows[0].n, 0);

    state.members = [DANA];
    await deliver("Issue Hook", labelled(state));
    const note = (body, over = {}) => ({
      project: project(state),
      user: { username: "dana" },
      issue: { iid: 7 },
      object_attributes: { id: 1, action: "create", noteable_type: "Issue", note: body, ...over },
    });
    await deliver("Note Hook", note("/windkeel approve"));
    assert.deepEqual(runs.signals.map((s) => [s.type, s.actor]), [["approval_granted", "dana"]]);
    state.members = [{ ...DANA, access_level: 20 }];
    await deliver("Note Hook", note("/windkeel cancel"));
    assert.deepEqual(runs.cancelled, []);
    for (const ignored of [note("looks good"), note("/windkeel cancel", { system: true }), note("/windkeel cancel", { internal: true })]) {
      assert.equal((await deliver("Note Hook", ignored)).body.intent, "ignore");
    }
  });
});

test("a GitLab webhook needs its own connection's secret, project and event", { skip }, async () => {
  await withHost("gitlab", async ({ pool, state, deliver, outcomes }) => {
    const wrongKey = await deliver("Issue Hook", labelled(state), { key: "whsec_wrong" });
    const noConnection = await deliver("Issue Hook", labelled(state), { target: "11111111-1111-1111-1111-111111111111" });
    assert.equal(wrongKey.status, 401);
    assert.deepEqual(noConnection, wrongKey, "an unknown connection answers like a wrong secret");
    assert.equal((await deliver("Issue Hook", labelled(state), { target: "not-a-uuid" })).status, 401);
    assert.equal((await deliver("Issue Hook", labelled(state), { id: "" })).status, 400);
    assert.equal((await pool.query("select count(*)::int as n from intake_delivery")).rows[0].n, 0);

    for (const [event, payload] of [
      ["Issue Hook", { ...labelled(state), project: { id: 1 } }],
      ["Issue Hook", labelled(state, { confidential: true })],
      ["Issue Hook", labelled(state, { action: "close" })],
      ["Issue Hook", { ...labelled(state), changes: { title: {} } }],
      ["Issue Hook", { ...labelled(state), user: { username: "project_4242_bot_ab12" } }],
      ["Confidential Issue Hook", labelled(state)],
      ["Push Hook", { project: project(state), user: { username: "dana" } }],
    ]) {
      const answer = await deliver(event, payload);
      assert.equal(answer.body.intent, "ignore", `${event}: ${JSON.stringify(answer.body)}`);
    }
    assert.deepEqual(outcomes, []);
  });
});

test("merging, closing and reviewing a GitLab merge request", { skip }, async () => {
  await withHost("gitlab", async ({ pool, state, deliver, runs }) => {
    await deliver("Issue Hook", labelled(state));
    const runId = await seedPullRequest(pool, 12);
    const branches = { source_project_id: state.projectId, target_project_id: state.projectId };
    const mr = (over) => ({ project: project(state), user: { username: "dana" }, object_attributes: { iid: 12, action: "merge", ...branches, ...over } });
    assert.equal((await deliver("Merge Request Hook", mr({ source_project_id: 9 }))).body.intent, "ignore");
    assert.equal((await deliver("Merge Request Hook", mr({ action: "approved" }))).body.intent, "ignore");
    assert.deepEqual(runs.signals, []);

    const review = await deliver("Note Hook", {
      project: project(state),
      user: { username: "dana" },
      merge_request: { iid: 12, ...branches },
      object_attributes: { id: 5, action: "create", noteable_type: "MergeRequest", type: "DiffNote", note: "Use the shared retry helper", position: { new_path: "src/upload.ts", new_line: 4 } },
    });
    assert.equal(review.body.intent, "pr_review", JSON.stringify(review.body));
    const notes = await pool.query("select status, source_ref from knowledge_note");
    assert.equal(notes.rows.length, 1);
    assert.equal(notes.rows[0].status, "suggested");

    await deliver("Merge Request Hook", mr({}));
    assert.deepEqual(runs.signals.map((s) => [s.id, s.source, s.payload.merged]), [[runId, "gitlab", true]]);
    const audit = await pool.query("select action, actor_text from audit_event where action = 'run.merged'");
    assert.deepEqual(audit.rows, [{ action: "run.merged", actor_text: "gitlab:dana" }]);
  });
});

test("Bitbucket pull request events, signed with the connection's secret", { skip }, async () => {
  await withHost("bitbucket", async ({ pool, connection, deliver, runs }) => {
    const { rows } = await pool.query("select external_id, repository_id, organization_id from scm_repository_connection");
    const uuid = rows[0].external_id;
    const started = await withTransaction(pool, (db) =>
      createTaskFromIntake(
        db,
        { organizationId: rows[0].organization_id, repositoryId: rows[0].repository_id, sourceType: "api", sourceReference: "api:1", title: "t", description: "- [ ] works", riskLevel: "low" },
        { startRun: async () => ({ enqueued: true }) },
      ),
    );
    await pool.query("update engineering_run set pr_number = 3 where id = $1", [started.runId]);
    const event = (over = {}) => ({
      actor: { type: "user", nickname: "dana" },
      repository: { uuid },
      pullrequest: { id: 3, source: { repository: { uuid } }, destination: { repository: { uuid } } },
      ...over,
    });
    assert.equal((await deliver("pullrequest:fulfilled", event(), { key: "whsec_wrong" })).status, 401);
    assert.equal((await deliver("pullrequest:fulfilled", event({ repository: { uuid: "{other}" } }))).body.intent, "ignore");
    const fork = { id: 3, source: { repository: { uuid: "{fork}" } }, destination: { repository: { uuid } } };
    assert.equal((await deliver("pullrequest:fulfilled", event({ pullrequest: fork }))).body.intent, "ignore");
    assert.equal((await deliver("repo:push", event())).body.intent, "ignore");
    const comment = await deliver("pullrequest:comment_created", event({ comment: { id: 8, content: { raw: "Name this better" }, inline: { path: "a.ts", to: 2 } } }));
    assert.equal(comment.body.intent, "pr_review", JSON.stringify(comment.body));
    assert.deepEqual(runs.signals, []);

    const closed = await deliver("pullrequest:rejected", event());
    assert.equal(closed.body.intent, "pr_closed", JSON.stringify(closed.body));
    assert.deepEqual(runs.signals.map((s) => [s.source, s.payload.merged]), [["bitbucket", false]]);
    assert.ok(connection.webhookPath.startsWith("/api/intake/bitbucket/"));
  });
});
