import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { handleApiRequest } from "../apps/ingress/dist/src/api/router.js";
import { attachmentObjects, listTaskAttachments } from "../dist/factory/task-attachments.js";
import { runAttachmentRetentionSweep } from "../dist/factory/task-attachment-retention.js";
import { seedFixtureRepository, TEST_POOL } from "./helpers.js";
import { MemoryStorage } from "./memory-storage.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

/**
 * Files attached to a task (ADR-0045): uploaded on their own, claimed by one task in the task's own
 * transaction, served back safely, and deleted when nothing needs them.
 */

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";
const TOKEN = "test-operator-token";
const REPO_ID = "11111111-1111-1111-1111-111111111111";
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("pixels")]);
const HOUR = 3_600_000;

async function withApi(fn, overrides = {}) {
  const schema = `windkeel_attach_${process.pid}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const pool = new Pool({ connectionString: await createMigratedDatabase(schema), ...TEST_POOL, options: `-c search_path=${schema}` });
  const storage = new MemoryStorage();
  try {
    await seedFixtureRepository(pool);
    const deps = {
      pool,
      control: { enqueue: async () => ({ enqueued: true }), startRun: async () => assert.fail("no run should start") },
      attachments: attachmentObjects(storage, "bucket"),
      ...overrides,
    };
    const call = (method, path, { body, rawBody, query = {}, headers = {}, token = TOKEN } = {}) =>
      handleApiRequest(deps, { token: TOKEN, subject: "operator" }, {
        method,
        path,
        query: { get: (name) => query[name] },
        headers: { authorization: `Bearer ${token}`, ...headers },
        body,
        rawBody,
      });
    const upload = (name, rawBody, prefix = "/v1") => call("POST", `${prefix}/tasks/attachments`, { rawBody, query: { name } });
    const createTask = (attachments, headers, prefix = "/v1") =>
      call("POST", `${prefix}/tasks`, { body: { repositoryId: REPO_ID, title: "t", description: "- [ ] it works", attachments }, headers });
    await fn({ pool, storage, call, upload, createTask });
  } finally {
    await pool.end();
    await dropMigratedDatabase(schema);
  }
}

const taskCount = async (pool) => (await pool.query("select count(*)::int as n from engineering_task")).rows[0].n;

test("uploaded files are claimed by the task in the order given, listed on it and served back", { skip }, async () => {
  await withApi(async ({ pool, storage, call, upload, createTask }) => {
    const log = await upload("C:\\tmp\\ser\u0007ver \u00e9.log", Buffer.from("<script>alert(1)</script>"));
    assert.equal(log.status, 201);
    assert.equal(log.body.attachment.name, "server \u00e9.log", "no path, no control characters");
    assert.equal(log.body.attachment.mediaType, "text/plain");
    const image = await upload("claims-to-be.html", PNG);
    assert.equal(image.body.attachment.mediaType, "image/png", "the type comes from the bytes, not the name");
    assert.equal(storage.objects.size, 2);

    const created = await createTask([image.body.attachment.id, log.body.attachment.id]);
    assert.equal(created.status, 202);
    const { taskId } = created.body;
    const { rows: modes } = await pool.query("select split_mode from engineering_task where id = $1", [taskId]);
    assert.equal(modes[0].split_mode, "never", "sub-tasks would not get the files");
    const asked = await call("POST", "/v1/tasks", {
      body: { repositoryId: REPO_ID, title: "t", description: "d", attachments: [image.body.attachment.id], split: "propose" },
    });
    assert.equal(asked.status, 400);
    const task = await call("GET", `/v1/tasks/${taskId}`);
    assert.deepEqual(task.body.attachments.map((a) => a.id), [image.body.attachment.id, log.body.attachment.id]);

    const file = await call("GET", `/v1/tasks/${taskId}/attachments/${image.body.attachment.id}`);
    assert.deepEqual(file.body, PNG);
    assert.equal(file.headers["content-type"], "image/png");
    assert.match(file.headers["content-disposition"], /^inline/);
    const text = await call("GET", `/v1/tasks/${taskId}/attachments/${log.body.attachment.id}`);
    assert.equal(text.headers["content-type"], "application/octet-stream");
    assert.equal(text.headers["content-disposition"], "attachment; filename*=UTF-8''server%20%C3%A9.log");
    assert.equal(text.headers["x-content-type-options"], "nosniff");
    assert.match(text.headers["content-security-policy"], /sandbox/);
  });
});

test("an attachment is claimed once, only in its own organization, and a refused task leaves nothing behind", { skip }, async () => {
  await withApi(async ({ pool, call, upload, createTask }) => {
    const { attachment } = (await upload("a.png", PNG)).body;
    const { taskId } = (await createTask([attachment.id])).body;
    const before = await taskCount(pool);

    const again = await createTask([attachment.id]);
    assert.equal(again.status, 422);
    assert.equal(again.body.code, "attachment_unavailable");
    assert.equal((await createTask([attachment.id], { "idempotency-key": "k-1" })).status, 422);

    const { rows } = await pool.query(
      "insert into organization (account_id, name) select account_id, 'platform' from organization where is_default returning id",
    );
    const elsewhere = await upload("b.png", PNG, `/v1/orgs/${rows[0].id}`);
    assert.equal(elsewhere.status, 201);
    const home = `/v1/orgs/${(await pool.query("select id from organization where is_default")).rows[0].id}`;
    const crossed = await createTask([elsewhere.body.attachment.id], {}, home);
    assert.deepEqual([crossed.status, crossed.body.code], [422, "attachment_unavailable"]);
    assert.equal(await taskCount(pool), before, "the task and its run rolled back with the claim");

    assert.equal((await call("GET", `/v1/orgs/${rows[0].id}/tasks/${taskId}/attachments/${attachment.id}`)).status, 404);
    assert.equal((await call("GET", `${home}/tasks/${taskId}/attachments/${elsewhere.body.attachment.id}`)).status, 404);
  });
});

test("a keyed request that is retried claims its files once and replays the first answer", { skip }, async () => {
  await withApi(async ({ upload, createTask }) => {
    const { attachment } = (await upload("a.png", PNG)).body;
    const first = await createTask([attachment.id], { "idempotency-key": "k-2" });
    const second = await createTask([attachment.id], { "idempotency-key": "k-2" });
    assert.equal(second.status, 202);
    assert.equal(second.body.taskId, first.body.taskId);
  });
});

test("bad uploads and bad lists are refused by name", { skip }, async () => {
  await withApi(async ({ upload, createTask }) => {
    const refusal = async (answer) => [(await answer).status, (await answer).body.code];
    assert.deepEqual(await refusal(upload("a.png", Buffer.alloc(0))), [400, "empty_attachment"]);
    assert.deepEqual(await refusal(upload(undefined, PNG)), [400, "missing_field"]);
    assert.deepEqual(await refusal(upload("a.bin", Buffer.alloc(4 * 1024 * 1024 + 1))), [413, "attachment_too_large"]);
    assert.deepEqual(await refusal(createTask("a.png")), [400, "invalid_attachments"]);
    assert.deepEqual(await refusal(createTask(["not-an-id"])), [400, "invalid_attachments"]);
    const many = Array.from({ length: 11 }, () => crypto.randomUUID());
    assert.deepEqual(await refusal(createTask(many)), [400, "too_many_attachments"]);
  });
});

test("a token that can only read cannot upload", { skip }, async () => {
  await withApi(async ({ call }) => {
    const minted = await call("POST", "/v1/tokens", { body: { name: "reader", permissions: ["runs.read"] } });
    assert.ok(minted.status < 300, JSON.stringify(minted.body));
    const refused = await call("POST", "/v1/tasks/attachments", { rawBody: PNG, query: { name: "a.png" }, token: minted.body.secret });
    assert.equal(refused.status, 403);
    assert.equal(refused.body.missing, "runs.write");
  });
});

test("without an object store uploads say so; a store that fails leaves no row", { skip }, async () => {
  await withApi(async ({ upload }) => assert.equal((await upload("a.png", PNG)).body.code, "storage_unconfigured"), { attachments: undefined });
  const down = { put: async () => Promise.reject(new Error("bucket down")), read: async () => PNG };
  await withApi(
    async ({ pool, upload }) => {
      await assert.rejects(upload("a.png", PNG), /bucket down/);
      assert.equal((await pool.query("select 1 from task_attachment")).rowCount, 0);
    },
    { attachments: down },
  );
});

test("the sweep deletes unclaimed uploads, and claimed files only 30 days after the task's last run", { skip }, async () => {
  await withApi(async ({ pool, storage, call, upload, createTask }) => {
    const abandoned = (await upload("abandoned.txt", Buffer.from("x"))).body.attachment;
    const kept = (await upload("kept.txt", Buffer.from("y"))).body.attachment;
    const { taskId } = (await createTask([kept.id])).body;
    const sweep = (days) => runAttachmentRetentionSweep(pool, storage, "bucket", new Date(Date.now() + days * 24 * HOUR));

    assert.deepEqual(await sweep(1), { expired: 0, abandoned: 0, interrupted: false });
    assert.deepEqual(await sweep(3), { expired: 0, abandoned: 1, interrupted: false });
    assert.equal((await pool.query("select 1 from task_attachment where id = $1", [abandoned.id])).rowCount, 0);
    assert.equal((await sweep(90)).expired, 0, "a live run keeps its files");

    await pool.query("update engineering_run set status = 'FAILED', completed_at = now() where task_id = $1", [taskId]);
    assert.equal((await sweep(29)).expired, 0);
    assert.equal((await sweep(31)).expired, 1);
    assert.equal(storage.objects.size, 0);
    assert.equal((await sweep(32)).expired, 0);

    assert.equal((await listTaskAttachments(pool, taskId)).length, 1, "the task still says it had a file");
    assert.equal((await call("GET", `/v1/tasks/${taskId}`)).body.attachments[0].expired, true);
    assert.equal((await call("GET", `/v1/tasks/${taskId}/attachments/${kept.id}`)).status, 410);
    const rerun = await call("POST", "/v1/runs", { body: { taskId } });
    assert.equal(rerun.status, 409);
    assert.equal(rerun.body.code, "attachments_expired");
  });
});
