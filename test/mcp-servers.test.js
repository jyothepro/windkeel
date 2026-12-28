/**
 * `/v1/mcp-servers` and what a run does with them (ADR-0048): who may add one, which URLs and headers
 * are refused, that a token is only ever stored sealed, and that a run's servers are frozen when it is
 * planned, may be dropped later, and never grow.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { handleApiRequest } from "../apps/ingress/dist/src/api/router.js";
import { recordAgentEvents, recordToolServersUnavailable } from "../dist/factory/agent-events.js";
import { freezeRunMcpServers, makerMcpServers } from "../dist/factory/mcp-servers.js";
import { insertAgentRun, insertEngineeringRun, insertEngineeringTask } from "../dist/factory/repositories.js";
import { generateSecretKeyPair } from "../dist/factory/secret-box.js";
import { FIXTURE_REPOSITORY_ID, seedFixtureRepository, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";

const PAIR = generateSecretKeyPair();
const BOOTSTRAP = "test-bootstrap-token";
const OTHER_REPO = "33333333-3333-3333-3333-333333333333";
const NOBODY = "00000000-0000-0000-0000-000000000000";
const TOKEN = "mcp-token-not-real-7f3a";
const URL_ = "https://mcp.example.com/docs/mcp/";

let serial = 0;
async function withApi(fn, extra = {}) {
  const schema = `windkeel_mcp_servers_test_${Date.now()}_${serial++}`;
  const schemaDbUrl = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: schemaDbUrl, ...TEST_POOL, options: `-c search_path=${schema}` });
  try {
    await seedFixtureRepository(pool);
    await seedFixtureRepository(pool, OTHER_REPO);
    const { rows } = await pool.query("select id from organization where is_default");
    const org = rows[0].id;
    const deps = {
      pool,
      control: {},
      secretPublicKey: PAIR.publicKey,
      modelEndpoint: { resolve: async (host) => (host === "inside.example.com" ? ["10.0.0.8"] : ["93.184.216.34"]) },
      ...extra,
    };
    const call = (method, path, body, bearer = BOOTSTRAP) =>
      handleApiRequest(deps, { token: BOOTSTRAP, subject: "operator" }, {
        method,
        path,
        query: { get: () => undefined },
        headers: { authorization: `Bearer ${bearer}` },
        body,
      });
    const add = async (body) => {
      const res = await call("POST", "/v1/mcp-servers", body);
      assert.equal(res.status, 201, JSON.stringify(res.body));
      return res.body.server;
    };
    await fn({ pool, org, call, add });
  } finally {
    await pool.end();
    await dropMigratedDatabase(schema);
  }
}

async function plannedRun(pool, org, repositoryId = FIXTURE_REPOSITORY_ID) {
  const task = await insertEngineeringTask(pool, {
    repositoryId,
    sourceType: "local",
    sourceReference: `mcp-${serial++}`,
    title: "t",
    description: "d",
    acceptanceCriteria: [],
    riskLevel: "low",
    priority: null,
    status: "OPEN",
  });
  const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
  await freezeRunMcpServers(pool, run.id, { organizationId: org, repositoryId });
  return run;
}

const serversOf = (pool, run, extra = {}) =>
  makerMcpServers(pool, { engineeringRunId: run.id, modelApiDomain: "api.openai.com", privateKeys: [PAIR.privateKey], ...extra });

// --- the API --------------------------------------------------------------------------------------

test("add a server, list it, turn it off, replace its token, delete it: the token is never returned or logged", { skip }, async () => {
  await withApi(async ({ pool, call, add }) => {
    const server = await add({ name: "docs", url: URL_, token: TOKEN });
    assert.equal(server.url, URL_, "the trailing slash is part of the endpoint");
    assert.equal(server.authHeader, "Authorization");
    assert.equal(server.last4, TOKEN.slice(-4));
    assert.equal(server.repositoryId, null);
    assert.equal(server.enabled, true);

    const listed = await call("GET", "/v1/mcp-servers");
    assert.deepEqual(listed.body.items, [server]);

    const off = await call("PATCH", `/v1/mcp-servers/${server.id}`, { enabled: false });
    assert.equal(off.body.server.enabled, false);
    assert.equal(off.body.server.last4, TOKEN.slice(-4), "turning it off keeps its token");
    const rotated = await call("PATCH", `/v1/mcp-servers/${server.id}`, { token: "another-token-9c1d", authHeader: "X-Api-Key" });
    assert.equal(rotated.body.server.last4, "9c1d");
    assert.equal(rotated.body.server.authHeader, "X-Api-Key");
    assert.equal(rotated.body.server.enabled, false);

    const { rows } = await pool.query("select row_to_json(m)::text as text from mcp_server m union all select row_to_json(a)::text from audit_event a");
    const stored = rows.map((r) => r.text).join("\n");
    assert.ok(!stored.includes(TOKEN) && !stored.includes("another-token-9c1d"));

    assert.deepEqual((await call("DELETE", `/v1/mcp-servers/${server.id}`)).body, { deleted: server.id });
    assert.equal((await call("DELETE", `/v1/mcp-servers/${server.id}`)).status, 404);
    const audit = await pool.query("select action from audit_event where action like 'mcp_server.%' order by seq");
    assert.deepEqual(audit.rows.map((r) => r.action), ["mcp_server.created", "mcp_server.updated", "mcp_server.updated", "mcp_server.deleted"]);
  });
});

test("names, URLs, headers, tokens and repositories that cannot work are refused", { skip }, async () => {
  await withApi(async ({ call, add }) => {
    const refused = async (body, code, status = 400) => {
      const res = await call("POST", "/v1/mcp-servers", { name: "docs", url: URL_, ...body });
      assert.equal(res.status, status, `${JSON.stringify(body)} → ${JSON.stringify(res.body)}`);
      assert.equal(res.body.code, code, JSON.stringify(body));
      assert.ok(!JSON.stringify(res.body).includes(TOKEN));
    };
    for (const name of ["", "Docs", "a_b", "1docs", "a".repeat(33), "workspace", "codex", "claude-tools", 7]) await refused({ name }, "invalid_mcp_server");
    for (const url of [
      "http://mcp.example.com/mcp",
      "https://user:pw@mcp.example.com/mcp",
      "https://mcp.example.com/mcp?key=1",
      "https://mcp.example.com:8443/mcp",
      "https://mcp.example.com./mcp",
      "https://93.184.216.34/mcp",
      "https://127.0.0.1/mcp",
      "https://inside.example.com/mcp",
      "https://metadata.internal/mcp",
      "https://api.openai.com/mcp",
      "https://API.github.com/mcp",
      "https://mcp.example.com/a*b",
      "not a url",
    ]) await refused({ url }, "unsafe_mcp_url");
    for (const authHeader of ["Host", "Content-Length", "Mcp-Session-Id", "Cookie", "X Key", "X-Key\r\nEvil"]) {
      await refused({ token: TOKEN, authHeader }, "invalid_mcp_server");
    }
    await refused({ authHeader: "X-Api-Key" }, "invalid_mcp_server");
    for (const token of ["short", "two words here", `${TOKEN}\nX-Evil: 1`]) await refused({ token, authHeader: "X-Api-Key" }, "invalid_mcp_server");
    await refused({ repositoryId: NOBODY }, "repository_not_granted", 422);

    await add({ name: "docs", url: URL_, token: "Basic dXNlcjpwYXNz" });
    await refused({}, "mcp_server_name_taken", 409);
    const none = await call("PATCH", "/v1/mcp-servers/not-a-uuid", { enabled: false });
    assert.equal(none.status, 404);
  });
});

test("a deployment that cannot seal refuses a token and still takes a server without one", { skip }, async () => {
  await withApi(
    async ({ call, add }) => {
      const res = await call("POST", "/v1/mcp-servers", { name: "docs", url: URL_, token: TOKEN });
      assert.equal(res.status, 503);
      assert.equal(res.body.code, "secrets_disabled");
      assert.equal((await add({ name: "open", url: URL_ })).authHeader, null);
    },
    { secretPublicKey: undefined },
  );
});

test("another organization's server does not exist, and an organization stops at 20", { skip }, async () => {
  await withApi(async ({ pool, org, call }) => {
    const mine = `/v1/orgs/${org}/mcp-servers`;
    const { rows } = await pool.query(
      "insert into organization (account_id, name) select account_id, 'Other' from organization where is_default returning id",
    );
    const foreign = await pool.query("insert into mcp_server (organization_id, name, url) values ($1, 'theirs', 'https://t.example.com/mcp') returning id", [rows[0].id]);
    const id = foreign.rows[0].id;
    assert.deepEqual((await call("GET", mine)).body.items, []);
    assert.equal((await call("PATCH", `${mine}/${id}`, { enabled: false })).status, 404);
    assert.equal((await call("PATCH", `${mine}/${id}`, { token: TOKEN })).status, 404);
    assert.equal((await call("DELETE", `${mine}/${id}`)).status, 404);
    for (let i = 0; i < 20; i++) assert.equal((await call("POST", mine, { name: `s${i}`, url: URL_ })).status, 201);
    const full = await call("POST", mine, { name: "one-more", url: URL_ });
    assert.equal(full.status, 409);
    assert.equal(full.body.code, "too_many_mcp_servers");
  });
});

test("a token that can only read sees the list and changes nothing", { skip }, async () => {
  await withApi(async ({ call, add }) => {
    const server = await add({ name: "docs", url: URL_ });
    const made = await call("POST", "/v1/tokens", { name: "reader", permissions: ["runs.read"], expiresInDays: 30 });
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const reader = made.body.secret;
    assert.equal((await call("GET", "/v1/mcp-servers", undefined, reader)).body.items.length, 1);
    for (const [method, path, body] of [
      ["POST", "/v1/mcp-servers", { name: "x", url: URL_ }],
      ["PATCH", `/v1/mcp-servers/${server.id}`, { enabled: false }],
      ["DELETE", `/v1/mcp-servers/${server.id}`],
    ]) {
      const res = await call(method, path, body, reader);
      assert.equal(res.status, 403);
      assert.equal(res.body.missing, "integrations.manage");
    }
  });
});

// --- the run --------------------------------------------------------------------------------------

test("a run gets the enabled servers of its organization and repository, and opens the token only when asked", { skip }, async () => {
  await withApi(async ({ pool, org, call, add }) => {
    await add({ name: "docs", url: URL_, token: TOKEN });
    await add({ name: "mine", url: "https://mine.example.com/mcp", repositoryId: FIXTURE_REPOSITORY_ID });
    await add({ name: "theirs", url: "https://theirs.example.com/mcp", repositoryId: OTHER_REPO });
    const off = await add({ name: "off", url: "https://off.example.com/mcp" });
    await call("PATCH", `/v1/mcp-servers/${off.id}`, { enabled: false });

    const run = await plannedRun(pool, org);
    const { servers, unavailable } = await serversOf(pool, run);
    assert.deepEqual(servers.map((s) => s.name), ["docs", "mine"]);
    assert.deepEqual(unavailable, []);
    assert.equal(servers[1].auth, undefined);
    assert.ok(!JSON.stringify(servers).includes(TOKEN));
    assert.equal(await servers[0].auth.resolveSecret(), TOKEN);
    const { rows } = await pool.query("select mcp_servers from engineering_run where id = $1", [run.id]);
    assert.deepEqual(rows[0].mcp_servers.map((s) => Object.keys(s).sort()), [["id", "name", "url"], ["id", "name", "url"]]);
  });
});

test("frozen: a later server never joins, a removed one drops out by name, a new token is picked up", { skip }, async () => {
  await withApi(async ({ pool, org, call, add }) => {
    const docs = await add({ name: "docs", url: URL_, token: TOKEN });
    const wiki = await add({ name: "wiki", url: "https://wiki.example.com/mcp", token: TOKEN });
    const run = await plannedRun(pool, org);
    const before = await serversOf(pool, run);

    await add({ name: "late", url: "https://late.example.com/mcp" });
    await freezeRunMcpServers(pool, run.id, { organizationId: org, repositoryId: FIXTURE_REPOSITORY_ID });
    await call("PATCH", `/v1/mcp-servers/${docs.id}`, { token: "another-token-9c1d" });
    await call("DELETE", `/v1/mcp-servers/${wiki.id}`);
    await add({ name: "wiki", url: "https://elsewhere.example.com/mcp" });

    const after = await serversOf(pool, run);
    assert.deepEqual(after.servers.map((s) => s.name), ["docs"], "same name, different server: still gone");
    assert.equal(await after.servers[0].auth.resolveSecret(), "another-token-9c1d");
    assert.deepEqual(after.unavailable.map((u) => u.server), ["wiki"]);
    await assert.rejects(before.servers[1].auth.resolveSecret(), /"wiki" was removed/);
  });
});

test("a server is left out, not fatal, when its token cannot be opened or it is on the model's host", { skip }, async () => {
  await withApi(async ({ pool, org, add }) => {
    await add({ name: "docs", url: URL_, token: TOKEN });
    await add({ name: "open", url: "https://llm.example.com/mcp" });
    const run = await plannedRun(pool, org);
    const other = await serversOf(pool, run, { privateKeys: [generateSecretKeyPair().privateKey], modelApiDomain: "llm.example.com" });
    assert.deepEqual(other.servers, []);
    assert.match(other.unavailable.find((u) => u.server === "docs").reason, /store the token again/);
    assert.match(other.unavailable.find((u) => u.server === "open").reason, /llm\.example\.com is the host/);
  });
});

test("a run from before this feature has no servers", { skip }, async () => {
  await withApi(async ({ pool, org, add }) => {
    const run = await plannedRun(pool, org);
    await pool.query("update engineering_run set mcp_servers = null where id = $1", [run.id]);
    await add({ name: "docs", url: URL_ });
    assert.deepEqual(await serversOf(pool, run), { servers: [], unavailable: [] });
  });
});

test("tool steps and a missing server reach the run's feed, the latter once per agent run", { skip }, async () => {
  await withApi(async ({ pool, org, call }) => {
    const run = await plannedRun(pool, org);
    const agent = await insertAgentRun(pool, { engineeringRunId: run.id, workerType: "codex", model: "m", role: "implementer", tokenUsage: null });
    await recordAgentEvents(pool, run.id, agent.id, 0, [
      { type: "tool_started", server: "docs", tool: "lookup" },
      { type: "tool_finished", server: "docs", tool: "lookup", ok: false },
    ]);
    const gone = [{ server: "wiki", reason: "removed" }, { server: "down", reason: "off" }];
    await recordToolServersUnavailable(pool, run.id, agent.id, gone);
    await recordToolServersUnavailable(pool, run.id, agent.id, gone);
    const res = await call("GET", `/v1/runs/${run.id}/events`);
    assert.equal(res.status, 200, JSON.stringify(res.body));
    const steps = res.body.items.filter((e) => e.kind === "agent").map((e) => e.event);
    assert.deepEqual(steps.map((s) => [s.type, s.server]).sort(), [
      ["tool_finished", "docs"],
      ["tool_server_unavailable", "down"],
      ["tool_server_unavailable", "wiki"],
      ["tool_started", "docs"],
    ]);
    assert.equal(steps.find((s) => s.type === "tool_finished").ok, false);
  });
});
