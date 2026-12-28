import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { handleApiRequest } from "../apps/ingress/dist/src/api/router.js";
import { insertEngineeringRun, insertEngineeringTask, updateEngineeringRun } from "../dist/factory/repositories.js";
import { createApiToken, PERMISSIONS } from "../dist/factory/tenancy.js";
import { seedFixtureRepository, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

/** `POST /v1/runs/{id}/model` (ADR-0049): an intent, answered 202 or with a named refusal. */

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";
const TOKEN = "test-operator-token";

const CONFIG = {
  version: 1,
  maker: { provider: "openai", vendor: "openai", model: "gpt-5-codex", keySource: "orqon", source: "operator", worker: "codex", harness: { id: "codex", version: "1.0.0" } },
  checker: [{ provider: "anthropic", vendor: "anthropic", model: "claude-sonnet-4-5", keySource: "orqon", source: "operator" }],
  resolvedAt: "2026-12-26T00:00:00.000Z",
  policyIds: [],
};

async function withApi(fn) {
  const schema = `windkeel_switch_api_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  const pool = new Pool({ connectionString: await createMigratedDatabase(schema), ...TEST_POOL, options: `-c search_path=${schema}` });
  try {
    await seedFixtureRepository(pool);
    const task = await insertEngineeringTask(pool, {
      repositoryId: "11111111-1111-1111-1111-111111111111",
      sourceType: "local",
      sourceReference: "switch",
      title: "t",
      description: "d",
      acceptanceCriteria: [],
      riskLevel: "low",
      priority: null,
      status: "OPEN",
    });
    const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
    await updateEngineeringRun(pool, run.id, { modelConfig: CONFIG });
    const deps = {
      pool,
      control: {},
      makerHarnesses: [
        { id: "codex", label: "Codex", default: true },
        { id: "claude-code", label: "Claude Code", default: false },
      ],
    };
    const call = (method, path, body, bearer = TOKEN) =>
      handleApiRequest(deps, { token: TOKEN, subject: "operator" }, {
        method,
        path,
        query: { get: () => undefined },
        headers: { authorization: `Bearer ${bearer}` },
        body,
      });
    await fn({
      pool,
      run,
      call,
      ask: (body, bearer) => call("POST", `/v1/runs/${run.id}/model`, body, bearer),
      setState: (status) => pool.query("update engineering_run set status = $1 where id = $2", [status, run.id]),
    });
  } finally {
    await pool.end();
    await dropMigratedDatabase(schema);
  }
}

test("a switch is queued, shown on the run, audited, and replaced by a later one", { skip }, async () => {
  await withApi(async ({ pool, run, call, ask, setState }) => {
    await setState("IMPLEMENTING");
    const first = await ask({ maker: { model: "gpt-5" } });
    assert.equal(first.status, 202, JSON.stringify(first.body));
    assert.equal(first.body.outcome, "queued");
    assert.match(first.body.note, /finishes its current turn/);
    await setState("VERIFYING");
    const second = await ask({ maker: { model: "gpt-5-mini" } });
    assert.match(second.body.note, /goes unused/);

    const read = (await call("GET", `/v1/runs/${run.id}`)).body;
    assert.deepEqual(read.modelSwitches.map((s) => [s.to, s.state]), [["gpt-5", "replaced"], ["gpt-5-mini", "pending"]]);
    assert.equal(read.modelConfig.maker.model, "gpt-5-codex", "the API records the intent; the factory applies it");
    const { rows } = await pool.query("select detail from audit_event where action = 'run.model_switch_requested'");
    assert.equal(rows.length, 2);

    await setState("CANCELLED");
    assert.equal((await call("GET", `/v1/runs/${run.id}`)).body.modelSwitches[1].state, "unused");
  });
});

test("refusals name their reason and record nothing", { skip }, async () => {
  await withApi(async ({ pool, run, call, ask, setState }) => {
    const refused = async (body, status, code) => {
      const result = await ask(body);
      assert.deepEqual([result.status, result.body.code], [status, code], JSON.stringify(result.body));
    };
    await setState("PROVISIONING");
    await refused({ maker: { model: "gpt-5" } }, 409, "maker_not_listening");
    await setState("COMPLETED");
    await refused({ maker: { model: "gpt-5" } }, 409, "run_terminal");
    await setState("IMPLEMENTING");
    await refused({}, 400, "missing_maker");
    await refused({ maker: { model: "gpt-5-codex" } }, 409, "same_model");
    await refused({ maker: { model: "gpt-5", harness: "opencode" } }, 422, "harness_unavailable");
    await refused({ maker: { model: "gpt-5", credentialId: "99999999-9999-4999-8999-999999999999" } }, 404, "credential_not_found");

    // GPT's work stays in the change, so Claude can't be the maker while Claude is the checker.
    await pool.query(
      `insert into agent_run (engineering_run_id, worker_type, model, role) values ($1, 'codex', 'gpt-5-codex', 'implementer')`,
      [run.id],
    );
    await refused({ maker: { model: "claude-opus-4-1" } }, 422, "no_independent_checker");
    await refused({ maker: { model: "claude-opus-4-1" }, checker: { model: "gpt-5" } }, 422, "no_independent_checker");
    const third = await ask({ maker: { model: "claude-opus-4-1" }, checker: { model: "google/gemini-2.5-pro", provider: "openrouter" } });
    assert.equal(third.status, 202, JSON.stringify(third.body));

    assert.equal((await pool.query("select 1 from run_model_switch")).rowCount, 1);
    assert.equal((await call("POST", "/v1/runs/99999999-9999-4999-8999-999999999999/model", { maker: { model: "gpt-5" } })).status, 404);
  });
});

test("another organization's run does not exist, and runs.write is required", { skip }, async () => {
  await withApi(async ({ pool, run, call, ask, setState }) => {
    await setState("IMPLEMENTING");
    const operator = (await pool.query("select id from principal where is_bootstrap")).rows[0].id;
    const { secret } = await createApiToken(pool, {
      name: "reader",
      ownerPrincipalId: operator,
      createdByPrincipalId: operator,
      organizationId: null,
      permissions: ["runs.read"],
      ceiling: PERMISSIONS,
    });
    const denied = await ask({ maker: { model: "gpt-5" } }, secret);
    assert.deepEqual([denied.status, denied.body.missing], [403, "runs.write"]);
    const home = (await pool.query("select id from organization where is_default")).rows[0].id;
    const { rows } = await pool.query(
      "insert into organization (account_id, name) select account_id, 'other-org' from organization where is_default returning id",
    );
    await pool.query("update engineering_task set organization_id = $1 where id = (select task_id from engineering_run where id = $2)", [rows[0].id, run.id]);
    assert.equal((await call("POST", `/v1/orgs/${home}/runs/${run.id}/model`, { maker: { model: "gpt-5" } })).status, 404);
  });
});
