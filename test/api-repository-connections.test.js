/**
 * `/v1/repositories/connections` (ADR-0051): connecting a GitLab or Bitbucket repository with three
 * tokens, who may do it, and what is refused. The hosts are the in-memory ones from `scm-fakes.js`.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Pool } from "pg";
import { handleApiRequest } from "../apps/ingress/dist/src/api/router.js";
import { generateSecretKeyPair } from "../dist/factory/secret-box.js";
import { deriveWebhookSecret } from "../dist/intake/webhook-endpoints.js";
import { openScmConnection } from "../dist/scm/connections.js";
import { fakeBitbucket, fakeGitLab } from "./scm-fakes.js";
import { TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const skip = process.env.TEST_DATABASE_URL ? false : "TEST_DATABASE_URL not set";
const BOOTSTRAP = "test-bootstrap-token";
const SIGNING_KEY = "k".repeat(40);
const PATH = "/v1/repositories/connections";
const GITLAB = {
  url: "https://gitlab.com/group/sub/project",
  apiToken: "glpat-api-token",
  pushToken: "glpat-push-token",
  readToken: "glpat-read-token",
};

let serial = 0;
async function withApi(fn) {
  const schema = `windkeel_api_scm_test_${Date.now()}_${serial++}`;
  const url = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: url, ...TEST_POOL, options: `-c search_path=${schema}` });
  const keys = generateSecretKeyPair();
  const deps = {
    pool,
    control: {},
    consoleUrl: "https://console.example",
    secretPublicKey: keys.publicKey,
    webhookSigningKey: () => SIGNING_KEY,
  };
  const call = (method, path, body, token = BOOTSTRAP) =>
    handleApiRequest(deps, { token: BOOTSTRAP, subject: "operator" }, {
      method,
      path,
      query: { get: () => undefined },
      headers: { authorization: `Bearer ${token}` },
      body,
    });
  try {
    await fn({ pool, deps, call, keys });
  } finally {
    await pool.end();
    await dropMigratedDatabase(schema);
  }
}

test("connecting a GitLab project seals its tokens, grants it and returns the webhook secret", { skip }, async () => {
  await withApi(async ({ pool, deps, call, keys }) => {
    const gitlab = fakeGitLab();
    deps.scmFetch = gitlab.fetch;
    const created = await call("POST", PATH, { ...GITLAB, intake: true });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const { connection, secret } = created.body;
    assert.equal(connection.provider, "gitlab");
    assert.equal(connection.fullName, "gitlab.com/group/sub/project");
    assert.equal(connection.webhookPath, `/api/intake/gitlab/${connection.id}`);
    assert.equal(secret, deriveWebhookSecret(SIGNING_KEY, connection.id, 1));

    const grants = await call("GET", "/v1/repositories/grants");
    assert.deepEqual(grants.body.items.map((g) => [g.fullName, g.intake]), [["gitlab.com/group/sub/project", true]]);
    const stored = await pool.query("select to_jsonb(c)::text as row from scm_repository_connection c");
    const audit = await pool.query("select action, detail::text as detail from audit_event where action like 'repository_connection%'");
    assert.deepEqual(audit.rows.map((r) => r.action), ["repository_connection.created"]);
    const list = await call("GET", PATH);
    for (const token of [GITLAB.apiToken, GITLAB.pushToken, GITLAB.readToken]) {
      for (const text of [stored.rows[0].row, audit.rows[0].detail, JSON.stringify(list.body), JSON.stringify(created.body)]) {
        assert.ok(!text.includes(token), "no token is stored in the clear or answered");
      }
    }
    const opened = await openScmConnection(pool, [keys.privateKey], { id: connection.id });
    assert.deepEqual(opened.tokens, { api: GITLAB.apiToken, push: GITLAB.pushToken, read: GITLAB.readToken });

    gitlab.state.canPush.add("glpat-push-token-2");
    const again = await call("POST", PATH, { ...GITLAB, pushToken: "glpat-push-token-2", intake: false });
    assert.equal(again.status, 201, JSON.stringify(again.body));
    assert.equal(again.body.connection.id, connection.id, "connecting again replaces the tokens");
    assert.equal(again.body.secret, secret, "and the webhook keeps working");

    assert.equal((await call("POST", `${PATH}/${connection.id}/delete`)).status, 200);
    assert.deepEqual((await call("GET", PATH)).body.items, []);
    assert.deepEqual((await call("GET", "/v1/repositories/grants")).body.items, []);
    assert.equal((await call("POST", `${PATH}/${connection.id}/delete`)).status, 404);
  });
});

test("connecting a Bitbucket repository", { skip }, async () => {
  await withApi(async ({ deps, call }) => {
    const bitbucket = fakeBitbucket();
    deps.scmFetch = bitbucket.fetch;
    const { state } = bitbucket;
    const [pushToken] = state.canPush;
    const readToken = [...state.canRead].find((t) => !state.canPush.has(t));
    const created = await call("POST", PATH, { url: `https://bitbucket.org/${state.path}`, apiToken: state.apiToken, pushToken, readToken });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.connection.fullName, `bitbucket.org/${state.path}`);
  });
});

test("what a connection refuses, before anything is stored", { skip }, async () => {
  await withApi(async ({ pool, deps, call }) => {
    const refused = async (body, status, code, state = {}) => {
      const fake = fakeGitLab(state);
      deps.scmFetch = fake.fetch;
      const result = await call("POST", PATH, body);
      assert.equal(result.status, status, JSON.stringify(result.body));
      if (code) assert.equal(result.body.code, code);
      return fake.state;
    };
    const untouched = await refused({ ...GITLAB, url: "https://internal.example/group/project" }, 422, "scm_host_not_allowed");
    assert.equal(untouched.calls.length + untouched.gitProbes.length, 0, "no request leaves for a host nobody allowed");
    await refused({ ...GITLAB, url: "https://github.com/acme/api" }, 400);
    await refused({ ...GITLAB, url: "https://user:pass@gitlab.com/group/project" }, 400);
    await refused({ ...GITLAB, url: "http://gitlab.com/group/project" }, 400);
    await refused({ ...GITLAB, readToken: "" }, 400);
    await refused({ ...GITLAB, readToken: GITLAB.pushToken }, 422, "read_token_can_push");
    await refused({ ...GITLAB, pushToken: GITLAB.readToken }, 422);
    await refused({ ...GITLAB, apiToken: "glpat-wrong-token" }, 422);
    await refused(GITLAB, 422, undefined, { forkedFrom: { id: 1 } });
    assert.equal((await pool.query("select count(*)::int as n from scm_repository_connection")).rows[0].n, 0);
    assert.equal((await pool.query("select count(*)::int as n from repository_grant")).rows[0].n, 0);

    deps.scmFetch = fakeGitLab().fetch;
    assert.equal((await call("POST", PATH, GITLAB, "not-a-token")).status, 403);
    deps.secretPublicKey = undefined;
    assert.equal((await call("POST", PATH, GITLAB)).body.code, "secrets_disabled");
    deps.webhookSigningKey = () => undefined;
    assert.equal((await call("POST", PATH, GITLAB)).body.code, "webhook_signing_unconfigured");
  });
});

test("a repository belongs to one organization's connection", { skip }, async () => {
  await withApi(async ({ pool, deps, call }) => {
    deps.scmFetch = fakeGitLab().fetch;
    const { connection } = (await call("POST", PATH, GITLAB)).body;
    const account = (await pool.query("insert into account (name) values ('Other') returning id")).rows[0].id;
    const other = (await pool.query("insert into organization (account_id, name) values ($1, 'other-org') returning id", [account])).rows[0].id;
    await pool.query("update scm_repository_connection set organization_id = $1", [other]);
    const claimed = await call("POST", PATH, GITLAB);
    assert.equal(claimed.status, 409);
    assert.equal(claimed.body.code, "repository_claimed");
    assert.deepEqual((await call("GET", PATH)).body.items, []);
    assert.equal((await call("POST", `${PATH}/${connection.id}/delete`)).status, 404);
  });
});
