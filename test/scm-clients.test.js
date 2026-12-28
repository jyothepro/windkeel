/**
 * GitLab and Bitbucket behind the client the factory already uses for GitHub (ADR-0051): the two
 * clients against in-memory hosts, the router that opens sealed tokens, and the unchanged
 * pull-request stage driven over each.
 */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { Pool } from "pg";
import { issueWebUrl, pullRequestDiffUrl, pullRequestWebUrl, scmLocation, splitFullName } from "@windkeel/api-contract";
import { NotFoundError } from "../dist/github/client.js";
import { FakeGitHubClient } from "../dist/github/fake.js";
import { BitbucketClient } from "../dist/scm/bitbucket.js";
import { GitLabClient } from "../dist/scm/gitlab.js";
import { RoutedScmClient, routedPushTokenIssuer } from "../dist/scm/routed.js";
import { generateSecretKeyPair, sealSecretV2 } from "../dist/factory/secret-box.js";
import { pullRequestUrl } from "../dist/factory/repository-entity.js";
import { applyPullRequestClosed } from "../dist/factory/pull-request-events.js";
import {
  getEngineeringRun,
  insertEngineeringRun,
  insertEngineeringTask,
  insertVerificationRun,
  updateVerificationRun,
} from "../dist/factory/repositories.js";
import { advanceRun } from "../dist/factory/run-service.js";
import { putGrant } from "../dist/factory/tenancy.js";
import { runBranchFor } from "../dist/factory/workflow/branch.js";
import { createPullRequestHandlers } from "../dist/factory/workflow/handlers/pr-creating.js";
import { gitHostFor } from "../dist/factory/workflow/handlers/candidate-capture.js";
import { FakeWorkflowProvider } from "../dist/factory/workflow/fake.js";
import { PostgresRunStateStore } from "../dist/factory/workflow/run-state-store.js";
import { SandboxGitCredentials } from "../dist/sandbox/git-credentials.js";
import { installPhasePolicy, repositoryHosts } from "../dist/sandbox/network-phase.js";
import { fakeBitbucket, fakeGitLab } from "./scm-fakes.js";
import { TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";
const CANDIDATE = "a".repeat(40);
const GITLAB_TOKENS = { api: "glpat-api-token", push: "glpat-push-token", read: "glpat-read-token" };
const BITBUCKET_TOKENS = { api: "ATCTT-api-token", push: "ATCTT-push-token", read: "ATCTT-read-token" };
const GITLAB_REF = { owner: "gitlab.com/group/sub", name: "project" };
const BITBUCKET_REF = { owner: "bitbucket.org/team", name: "service" };
const noSleep = async () => {};
let serial = 0;

const gitlab = (fake) =>
  new GitLabClient({ host: "gitlab.com", path: "group/sub/project", tokens: GITLAB_TOKENS, fetch: fake.fetch, sleep: noSleep });
const bitbucket = (fake) => new BitbucketClient({ path: "team/service", tokens: BITBUCKET_TOKENS, fetch: fake.fetch, sleep: noSleep });

async function withDb(fn) {
  const schema = `windkeel_scm_test_${Date.now()}_${serial++}`;
  const url = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: url, ...TEST_POOL, options: `-c search_path=${schema}` });
  try {
    await fn(pool);
  } finally {
    await dropMigratedDatabase(schema);
    await pool.end();
  }
}

async function connect(pool, ref, provider, tokens, keys, { externalId = "4242" } = {}) {
  const { rows: orgs } = await pool.query("select id from organization where is_default");
  const { rows } = await pool.query(
    "insert into repository (owner, name, default_branch, clone_url) values ($1, $2, 'trunk', $3) returning id",
    [ref.owner, ref.name, `https://${ref.owner}/${ref.name}.git`],
  );
  const repositoryId = rows[0].id;
  await pool.query("insert into repository_grant (organization_id, repository_id, intake) values ($1, $2, true)", [orgs[0].id, repositoryId]);
  const id = randomUUID();
  const seal = (role) => sealSecretV2(keys.publicKey, `scm_connection:${id}:${repositoryId}:${role}`, tokens[role]).sealed;
  await pool.query(
    `insert into scm_repository_connection
       (id, organization_id, repository_id, provider, host, external_id, sealed_api_token, sealed_push_token, sealed_read_token,
        keypair_id, api_last4, push_last4, read_last4)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'k', 'aaaa', 'bbbb', 'cccc')`,
    [id, orgs[0].id, repositoryId, provider, ref.owner.split("/")[0], externalId, seal("api"), seal("push"), seal("read")],
  );
  return { id, organizationId: orgs[0].id, repositoryId };
}

test("a repository's full name says which host it is on", () => {
  assert.deepEqual(scmLocation("jyothepro/windkeel"), { provider: "github", host: "github.com", path: "jyothepro/windkeel" });
  assert.deepEqual(scmLocation("gitlab.com/group/sub/project"), { provider: "gitlab", host: "gitlab.com", path: "group/sub/project" });
  assert.equal(scmLocation("bitbucket.org/team/service").provider, "bitbucket");
  assert.equal(splitFullName("a/b/c"), null, "a three-part name must begin with a host");
  assert.equal(splitFullName("a//b"), null);
  assert.equal(pullRequestWebUrl("gitlab.com/group/project", 3), "https://gitlab.com/group/project/-/merge_requests/3");
  assert.equal(pullRequestWebUrl("bitbucket.org/team/service", 3), "https://bitbucket.org/team/service/pull-requests/3");
  assert.equal(pullRequestWebUrl("o/r", 3), "https://github.com/o/r/pull/3");
  assert.equal(issueWebUrl("gitlab.com/group/project", 3), "https://gitlab.com/group/project/-/issues/3");
  assert.equal(pullRequestDiffUrl("https://gitlab.com/g/p/-/merge_requests/3"), "https://gitlab.com/g/p/-/merge_requests/3/diffs");
  assert.equal(pullRequestDiffUrl("https://github.com/o/r/pull/3"), "https://github.com/o/r/pull/3/files");
  assert.equal(
    pullRequestUrl({ owner: "gitlab.com/g", cloneUrl: "https://gitlab.com/g/p.git" }, 3),
    "https://gitlab.com/g/p/-/merge_requests/3",
  );
});

test("GitLab: a comment that begins with a slash cannot run a quick action", async () => {
  const fake = fakeGitLab();
  const client = gitlab(fake);
  await client.createIssueComment(GITLAB_REF, 7, "Summary\n/merge\n  /approve\nhttps://x/merge and/or");
  assert.equal(fake.state.notes.issues[7][0].body, "Summary\n&#47;merge\n  &#47;approve\nhttps://x/merge and/or");
  fake.state.branches["windkeel/x"] = CANDIDATE;
  await client.createPullRequest({ repository: GITLAB_REF, headRef: "windkeel/x", baseRef: "trunk", title: "t", body: "/merge" });
  assert.equal(fake.state.mergeRequests[0].description, "&#47;merge");
});

test("GitLab: a merge request whose head is not ready yet is read again", async () => {
  const fake = fakeGitLab({ branches: { "windkeel/x": CANDIDATE }, lateSha: true });
  const pull = await gitlab(fake).createPullRequest({ repository: GITLAB_REF, headRef: "windkeel/x", baseRef: "trunk", title: "t", body: "b" });
  assert.equal(pull.headSha, CANDIDATE);
  assert.equal(pull.draft, true);
});

test("GitLab: permission is the exact member's highest active access level", async () => {
  const fake = fakeGitLab({
    members: [
      { username: "dana", access_level: 20, state: "active" },
      { username: "dana", access_level: 30, state: "active" },
      { username: "dana2", access_level: 50, state: "active" },
      { username: "gone-dana", access_level: 40, state: "blocked" },
    ],
  });
  const client = gitlab(fake);
  assert.equal((await client.getCollaboratorPermission(GITLAB_REF, "dana")).permission, "write");
  assert.equal((await client.getCollaboratorPermission(GITLAB_REF, "gone-dana")).permission, "none");
  assert.equal((await client.getCollaboratorPermission(GITLAB_REF, "nobody")).permission, "none");
});

test("GitLab: merge commits are told apart, oldest first, and forks' merge requests are not ours", async () => {
  const fake = fakeGitLab({
    commits: {
      ["c".repeat(40)]: { email: "dana@example.com", at: "2026-01-02", parents: ["a", "b"] },
      ["b".repeat(40)]: { email: "factory@windkeel.invalid", at: "2026-01-01", parents: ["a"] },
    },
    mergeRequests: [{ iid: 1, state: "opened", source_branch: "x", source_project_id: 9, target_project_id: 4242, sha: CANDIDATE }],
  });
  const client = gitlab(fake);
  assert.deepEqual((await client.listPullRequestCommits(GITLAB_REF, 1)).map((c) => c.parentCount), [1, 2]);
  assert.deepEqual(await client.listPullRequests({ repository: GITLAB_REF, headRef: "x" }), []);
});

test("GitLab: a confidential issue is not read, and errors never carry the token", async () => {
  const fake = fakeGitLab({ issues: { 7: { title: "secret", confidential: true } } });
  await assert.rejects(gitlab(fake).getIssue(GITLAB_REF, 7), { name: "NotFoundError" });
  const leaky = new GitLabClient({
    host: "gitlab.com",
    path: "g/p",
    tokens: GITLAB_TOKENS,
    sleep: noSleep,
    fetch: async (_url, init) => new Response(JSON.stringify({ message: `bad ${init.headers.authorization}` }), { status: 422 }),
  });
  await assert.rejects(leaky.getProject(), (error) => /\[redacted\]/.test(error.message) && !error.message.includes(GITLAB_TOKENS.api));
});

test("Bitbucket: hidden markers survive the round trip and a page link to another host is refused", async () => {
  const fake = fakeBitbucket();
  const client = bitbucket(fake);
  const comment = await client.createIssueComment(BITBUCKET_REF, 5, "<!-- windkeel:run:1 -->\n\n<details>\n<summary>Cost</summary>\n\nx\n\n</details>", "pull_request");
  const raw = fake.state.comments[5][0].content.raw;
  assert.doesNotMatch(raw, /<!--|<details>/);
  assert.match(raw, /\*\*Cost\*\*/);
  assert.match(comment.body, /<!-- windkeel:run:1 -->/);
  await assert.rejects(client.createIssueComment(BITBUCKET_REF, 5, "x"), { name: "NotFoundError" }, "Bitbucket Cloud has no issues");

  const evil = new BitbucketClient({
    path: "team/service",
    tokens: BITBUCKET_TOKENS,
    sleep: noSleep,
    fetch: async () => new Response(JSON.stringify({ values: [], next: "https://evil.example/2.0/x" })),
  });
  await assert.rejects(evil.listCheckRuns(BITBUCKET_REF, CANDIDATE), /another origin/);
});

const many = (count, type) => Array.from({ length: count }, (_, i) => ({ path: `src/f${i}.ts`, type }));

test("GitLab: a branch's files are listed across pages without directories, and a missing branch is not found", async () => {
  const fake = fakeGitLab({ branches: { trunk: CANDIDATE }, tree: [{ path: "src", type: "tree" }, ...many(130, "blob")] });
  const listing = await gitlab(fake).listFiles(GITLAB_REF, "trunk");
  assert.equal(listing.paths.length, 130);
  assert.ok(!listing.paths.includes("src"));
  assert.equal(listing.truncated, false);
  await assert.rejects(() => gitlab(fake).listFiles(GITLAB_REF, "gone"), NotFoundError);
});

test("Bitbucket: a branch with a slash is listed by its commit, and a tree cut by depth says so", async () => {
  const tree = [{ path: "src", type: "commit_directory" }, ...many(130, "commit_file")];
  const fake = fakeBitbucket({ branches: { "release/1": CANDIDATE }, tree });
  const listing = await bitbucket(fake).listFiles(BITBUCKET_REF, "release/1");
  assert.equal(listing.paths.length, 130);
  assert.equal(listing.truncated, false);
  await assert.rejects(() => bitbucket(fake).listFiles(BITBUCKET_REF, "gone"), NotFoundError);
  fake.state.tree = [{ path: "a/b/c/d/e/f/g/h/i/j/k/l", type: "commit_directory" }];
  assert.equal((await bitbucket(fake).listFiles(BITBUCKET_REF, "release/1")).truncated, true);
});

test("the connected host is reachable while a sandbox installs; an unparseable url adds nothing", () => {
  assert.deepEqual(repositoryHosts("https://gitlab.example.com/g/p.git"), ["gitlab.example.com"]);
  assert.deepEqual(repositoryHosts("/tmp/repo"), []);
  assert.ok(installPhasePolicy({ extraHosts: repositoryHosts("https://bitbucket.org/t/s.git") }).allowedDomains.includes("bitbucket.org"));
});

async function verifiedRun(pool, repositoryId, source) {
  const task = await insertEngineeringTask(pool, {
    repositoryId,
    ...source,
    title: "Uploader retries are missing",
    description: "It gives up on the first 500.",
    acceptanceCriteria: [{ id: "AC1", text: "retries", source: { kind: "linked_issue", ref: "x" } }],
    riskLevel: "low",
    priority: null,
    status: "IN_PROGRESS",
  });
  const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
  const verification = await insertVerificationRun(pool, { engineeringRunId: run.id, candidateSha: CANDIDATE, policyVersion: "windkeel@test" });
  await updateVerificationRun(pool, verification.id, {
    verdict: "warn",
    completedAt: new Date(),
    riskSummary: { blocking: [], nonBlocking: [], unsatisfied: [], satisfied: ["AC1"] },
  });
  for (const state of ["CLASSIFYING", "PLANNING", "PROVISIONING", "IMPLEMENTING", "VERIFYING", "PR_CREATING"]) {
    await advanceRun(pool, run.id, state, "test seed");
  }
  return { task, run };
}

function routed(pool, keys, fetch) {
  return new RoutedScmClient({ pool, github: new FakeGitHubClient({ repositories: [] }), privateKeys: () => [keys.privateKey], fetch });
}

function stageDeps(pool, github) {
  return {
    pool,
    github,
    config: { repository: { url: "/unused", baseRevision: "HEAD" }, gitHost: "github.com", gitAuthorEmail: "factory@windkeel.invalid" },
  };
}

async function drive(pool, deps, runId) {
  const provider = new FakeWorkflowProvider({ store: new PostgresRunStateStore(pool) });
  for (const handler of createPullRequestHandlers(deps)) provider.register(handler);
  await provider.start();
  await provider.startRun(runId);
  await provider.drain();
  return provider;
}

async function again(pool, provider, runId) {
  await pool.query("update engineering_run set status = 'PR_CREATING' where id = $1", [runId]);
  await provider.startRun(runId);
  await provider.drain();
}

test("GitLab: a verified run opens one draft merge request, one status and one sticky note, twice over", { skip }, async () => {
  await withDb(async (pool) => {
    const keys = generateSecretKeyPair();
    const { repositoryId } = await connect(pool, GITLAB_REF, "gitlab", GITLAB_TOKENS, keys);
    const { run, task } = await verifiedRun(pool, repositoryId, { sourceType: "gitlab_issue", sourceReference: "gitlab.com/group/sub/project#7" });
    const branch = runBranchFor(run.id, task);
    assert.match(branch, /^windkeel\/issue-7-/);
    const fake = fakeGitLab({ branches: { [branch]: CANDIDATE } });
    const deps = stageDeps(pool, routed(pool, keys, fake.fetch));
    const provider = await drive(pool, deps, run.id);
    try {
      const [mr] = fake.state.mergeRequests;
      const after = await getEngineeringRun(pool, run.id);
      assert.equal(after.status, "WAITING_FOR_HUMAN");
      assert.equal(after.prNumber, mr.iid);
      assert.equal(mr.title, "Draft: Uploader retries are missing");
      assert.equal(mr.target_branch, "trunk");
      assert.match(mr.description, /Resolves #7/);
      assert.equal(fake.state.statuses[0].status, "success", "a warning does not block the merge request");
      assert.match(fake.state.statuses[0].description, /WARN/);
      assert.equal(fake.state.notes.issues[7].length, 1, "the issue hears once");

      await again(pool, provider, run.id);
      assert.equal(fake.state.mergeRequests.length, 1);
      assert.equal(fake.state.notes.merge_requests[mr.iid].length, 1, "the sticky note is updated in place");
      assert.equal(fake.state.statuses.length, 1);
      assert.equal(await gitHostFor(deps, run.id), "gitlab.com");
    } finally {
      await provider.stop();
    }
  });
});

test("Bitbucket: a verified run opens one draft pull request and adopts it on a second delivery", { skip }, async () => {
  await withDb(async (pool) => {
    const keys = generateSecretKeyPair();
    const { repositoryId } = await connect(pool, BITBUCKET_REF, "bitbucket", BITBUCKET_TOKENS, keys);
    const { run, task } = await verifiedRun(pool, repositoryId, { sourceType: "api", sourceReference: "x" });
    const fake = fakeBitbucket({ branches: { [runBranchFor(run.id, task)]: CANDIDATE } });
    const provider = await drive(pool, stageDeps(pool, routed(pool, keys, fake.fetch)), run.id);
    try {
      const [pull] = fake.state.pullRequests;
      const after = await getEngineeringRun(pool, run.id);
      assert.equal(after.status, "WAITING_FOR_HUMAN", "the short head hash was resolved to the verified commit");
      assert.equal(pull.draft, true);
      assert.equal(fake.state.statuses[0].state, "SUCCESSFUL");
      await again(pool, provider, run.id);
      assert.equal(fake.state.pullRequests.length, 1, "an open draft is found, though Bitbucket hides drafts by default");
      assert.equal(fake.state.comments[pull.id].length, 1);
      assert.equal(fake.state.statuses.length, 1);
    } finally {
      await provider.stop();
    }
  });
});

test("each role is handed only its own token, and a disconnected repository gets none", { skip }, async () => {
  await withDb(async (pool) => {
    const keys = generateSecretKeyPair();
    const { id } = await connect(pool, GITLAB_REF, "gitlab", GITLAB_TOKENS, keys);
    const client = routed(pool, keys, fakeGitLab().fetch);
    const broker = new SandboxGitCredentials(client);
    const maker = await broker.forWorkspace("w1", "maker", GITLAB_REF);
    const verifier = await broker.forWorkspace("w2", "verifier", GITLAB_REF);
    assert.deepEqual([maker.username, maker.token, maker.permission], ["oauth2", GITLAB_TOKENS.push, "write"]);
    assert.deepEqual([verifier.token, verifier.permission], [GITLAB_TOKENS.read, "read"]);

    const revoked = [];
    const github = { mint: async () => ({ username: "x-access-token", token: "ghs", expiresAt: "" }), revoke: async (t) => void revoked.push(t.token) };
    const issuer = routedPushTokenIssuer({ pool, privateKeys: () => [keys.privateKey] }, github);
    const stored = await issuer.mint({ repositoryUrl: "https://gitlab.com/group/sub/project.git", branch: "b", purpose: "p" });
    assert.equal(stored.token, GITLAB_TOKENS.push);
    await issuer.revoke(stored);
    const minted = await issuer.mint({ repositoryUrl: "https://github.com/o/r.git", branch: "b", purpose: "p" });
    await issuer.revoke(minted);
    assert.deepEqual(revoked, ["ghs"], "only GitHub's minted token is revoked");

    assert.throws(() => client.refuse("pull_request.merge"), { name: "RefusedOperationError" });
    await pool.query("delete from scm_repository_connection where id = $1", [id]);
    await assert.rejects(client.getRepository(GITLAB_REF), /no longer connected/);
  });
});

test("another account cannot be granted a connected repository, and a merge is recorded as the host's", { skip }, async () => {
  await withDb(async (pool) => {
    const keys = generateSecretKeyPair();
    const { repositoryId } = await connect(pool, GITLAB_REF, "gitlab", GITLAB_TOKENS, keys);
    const { rows: accounts } = await pool.query("insert into account (name) values ('other') returning id");
    const { rows: orgs } = await pool.query("insert into organization (account_id, name) values ($1, 'other') returning id", [accounts[0].id]);
    const { rows: people } = await pool.query("insert into principal (account_id, kind, display_name) values ($1, 'user', 'Dana') returning id", [accounts[0].id]);
    await assert.rejects(
      putGrant(pool, { organizationId: orgs[0].id, repositoryId, intake: false, createdByPrincipalId: people[0].id }),
      /another account/,
    );

    const { run } = await verifiedRun(pool, repositoryId, { sourceType: "gitlab_issue", sourceReference: "gitlab.com/group/sub/project#7" });
    await pool.query("update engineering_run set pr_number = 9 where id = $1", [run.id]);
    const signals = [];
    const result = await applyPullRequestClosed(
      { db: pool, control: { signal: async (_id, signal) => void signals.push(signal) } },
      { repositoryId, pullNumber: 9, merged: true, sender: "dana", via: "gitlab" },
    );
    await result.afterCommit();
    assert.equal(signals[0].source, "gitlab");
    const { rows } = await pool.query("select actor_text, actor_kind from audit_event where action = 'run.merged'");
    assert.deepEqual(rows, [{ actor_text: "gitlab:dana", actor_kind: "system" }]);
  });
});
