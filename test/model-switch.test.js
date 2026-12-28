import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { FakeSandboxProvider } from "../dist/sandbox/fake.js";
import { FakeHumanWorkspaceProvider } from "../dist/sandbox/human-workspace.js";
import { chosenCheckerIndex, independenceOf } from "../dist/factory/model-policy.js";
import { latestAppliedSwitch, listModelSwitches, modelSwitchState, requestModelSwitch, switchedModels } from "../dist/factory/model-switch.js";
import {
  getEngineeringRun,
  insertEngineeringRun,
  insertEngineeringTask,
  insertRepairAttempt,
  insertVerificationRun,
  listAgentRuns,
  listWorkspaces,
  updateEngineeringRun,
  updateVerificationRun,
} from "../dist/factory/repositories.js";
import { advanceRun } from "../dist/factory/run-service.js";
import { listGuidance, recordGuidance } from "../dist/factory/run-guidance.js";
import { liveHumanSession, queueHumanIntent, requestHumanSession, runCandidateHistory } from "../dist/factory/human-session.js";
import { withCheckerModels } from "../dist/factory/workflow/checker-models.js";
import { PostgresRunStateStore } from "../dist/factory/workflow/run-state-store.js";
import { SandboxRegistry } from "../dist/factory/workflow/sandbox-registry.js";
import { WorkerSessionRegistry } from "../dist/factory/workflow/session-registry.js";
import { createProvisioningHandler } from "../dist/factory/workflow/handlers/provisioning.js";
import { createImplementingHandler } from "../dist/factory/workflow/handlers/implementing.js";
import { createRepairingHandler } from "../dist/factory/workflow/handlers/repairing.js";
import { createHumanEditingHandler } from "../dist/factory/workflow/handlers/human-editing.js";
import { authorFor } from "../dist/factory/workflow/handlers/verifying.js";
import { bareFixtureRepo, seedFixtureRepository, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

/**
 * Switching a run's maker model while it works (ADR-0049), stage by stage against real git and the
 * fake sandboxes: at a turn boundary and never mid-turn, on the same checkout, each model's work
 * under its own name, and a checker independent of every maker the run has had.
 */

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? false : "TEST_DATABASE_URL not set";
let counter = 0;

const git = (cwd, ...args) =>
  execFileSync("git", args, { cwd, encoding: "utf8", env: { ...process.env, GIT_CONFIG_GLOBAL: "/dev/null" } }).trim();

const choice = (provider, vendor, model, extra = {}) => ({ provider, vendor, model, keySource: "orqon", source: "operator", ...extra });
const CONFIG = {
  version: 1,
  maker: choice("openai", "openai", "gpt-5-codex", { worker: "alpha", harness: { id: "alpha", version: "1.0.0" } }),
  checker: [choice("anthropic", "anthropic", "claude-sonnet-4-5")],
  resolvedAt: "2026-12-26T00:00:00.000Z",
  policyIds: [],
};

/** Every start opens a new session; each turn edits a file named after its session and turn. */
class ScriptedWorker {
  constructor(name) {
    this.name = name;
    this.version = "1.0.0";
    this.capabilities = { resumableSessions: true, reattachableSessions: true, reattachedSessionsAcceptNewTurns: true };
    this.starts = [];
    this.sends = [];
    this.attached = [];
    this.holdTurn = false;
    this.idle = false;
    this.files = [];
  }
  async edit(sandbox, file) {
    if (this.idle) return;
    this.files.push(file);
    await sandbox.writeFile(file, `// ${file}\n`);
  }
  async start(input) {
    this.starts.push(input);
    const id = `${this.name}-${this.starts.length}`;
    this.sandbox = input.sandbox;
    await this.edit(input.sandbox, `${id}.js`);
    return { id };
  }
  reference(session) {
    return { id: session.id, workerType: this.name, adapterState: { baseRevision: "a".repeat(40) } };
  }
  async attach(ref) {
    this.attached.push(ref.id);
    return { id: ref.id };
  }
  async send(session, message) {
    this.sends.push({ session: session.id, message });
    await this.edit(this.sandbox, `${session.id}-turn-${this.sends.length + 1}.js`);
  }
  async cancel() {}
  async poll(session) {
    if (this.holdTurn) return { events: [], turnEnded: false };
    return { events: [{ type: "message", text: `${session.id} says done` }, { type: "completed" }], turnEnded: true };
  }
  async *events() {}
  async result() {
    return {
      outcome: "completed",
      diff: { patch: this.allFiles().map((f) => `+${f}`).join("\n"), filesChanged: this.allFiles(), truncated: false },
      usage: { inputTokens: 1, outputTokens: 1 },
    };
  }
  allFiles() {
    return this.shared.flatMap((worker) => worker.files);
  }
}

async function withRun(fn) {
  const schema = `windkeel_switch_${Date.now()}_${process.pid}_${counter++}`;
  const pool = new Pool({ connectionString: await createMigratedDatabase(schema), ...TEST_POOL, options: `-c search_path=${schema}` });
  const remote = bareFixtureRepo({ test: "true" });
  const registry = new SandboxRegistry();
  const workspaces = new FakeHumanWorkspaceProvider();
  const alpha = new ScriptedWorker("alpha");
  const beta = new ScriptedWorker("beta");
  alpha.shared = beta.shared = [alpha, beta];
  try {
    await seedFixtureRepository(pool, { cloneUrl: remote.bare, defaultBranch: "HEAD" });
    const task = await insertEngineeringTask(pool, {
      repositoryId: "11111111-1111-1111-1111-111111111111",
      sourceType: "local",
      sourceReference: "switch",
      title: "Greet",
      description: "Make index.js print hello.",
      acceptanceCriteria: [{ id: "ac-1", text: "it greets" }],
      riskLevel: "low",
      priority: null,
      status: "OPEN",
    });
    const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 10_000, wallClockCapSeconds: 7200 });
    await updateEngineeringRun(pool, run.id, { modelConfig: CONFIG, selectedModel: "gpt-5-codex", selectedWorker: "alpha" });
    for (const to of ["CLASSIFYING", "PLANNING", "PROVISIONING"]) await advanceRun(pool, run.id, to, "test seed");
    const deps = {
      pool,
      sandboxes: new FakeSandboxProvider(),
      workers: new Map([["alpha", alpha], ["beta", beta]]),
      registry,
      sessions: new WorkerSessionRegistry(),
      humanEditing: {
        workspaces,
        pushTokens: { mint: async () => ({ username: "x", token: "t", expiresAt: new Date(Date.now() + 3_600_000).toISOString() }), revoke: async () => {} },
      },
      config: {
        repository: { url: remote.bare, baseRevision: "HEAD" },
        makerModel: "gpt-5-codex",
        makerVendor: "openai",
        modelApiDomain: "api.openai.com",
        modelKeyEnvVar: "OPENAI_API_KEY",
        modelPricing: { usdPerInputToken: 1, usdPerOutputToken: 1 },
        usdPerCpuMs: 0,
        usdPerEgressByte: 0,
        railsCheckIntervalMs: 60_000,
        workspaceTtlMs: 600_000,
        gitHost: "github.com",
        gitAuthorName: "Windkeel Factory",
        gitAuthorEmail: "factory@windkeel.invalid",
        policyVersion: "test",
        checkerModels: { endpoints: [{ vendor: "anthropic", model: "claude-sonnet-4-5", apiKey: "k" }], maker: { vendor: "openai", model: "gpt-5-codex" } },
      },
    };
    const store = new PostgresRunStateStore(pool);
    const handlers = {
      PROVISIONING: createProvisioningHandler(deps),
      IMPLEMENTING: createImplementingHandler(deps),
      REPAIRING: createRepairingHandler(deps),
      HUMAN_EDITING: createHumanEditingHandler(deps),
    };
    const state = async () => (await getEngineeringRun(pool, run.id)).status;
    const deliver = async () => {
      const current = await state();
      const outcome = await handlers[current].handle({
        engineeringRunId: run.id,
        state: current,
        attempt: 1,
        isCancellationRequested: async () => false,
        takeSignals: async () => [],
        runs: store,
      });
      if (outcome.kind === "transition") await store.commit(run.id, outcome.to, outcome.reason ?? null, outcome.stopReason ?? null);
      return outcome;
    };
    const failVerification = async (sha) => {
      const verification = await insertVerificationRun(pool, { engineeringRunId: run.id, candidateSha: sha, baseSha: "HEAD", policyVersion: "test" });
      await updateVerificationRun(pool, verification.id, { verdict: "fail", startedAt: new Date(), completedAt: new Date() });
      await insertRepairAttempt(pool, {
        engineeringRunId: run.id,
        verificationRunId: verification.id,
        attemptNumber: 1,
        repairPacket: { failed_criteria: ["ac-1"], repair_constraints: ["fix ac-1 only"] },
      });
      await store.commit(run.id, "REPAIRING", "test", null);
    };
    await deliver();
    await fn({
      pool,
      run,
      deps,
      alpha,
      beta,
      remote,
      workspaces,
      state,
      deliver,
      failVerification,
      ask: (maker, checker) => requestModelSwitch(pool, { engineeringRunId: run.id, actor: "jyo", request: { maker, ...(checker ? { checker } : {}) } }),
      switches: async () => (await listModelSwitches(pool, run.id)).map((s) => modelSwitchState(s, "IMPLEMENTING")),
      config: async () => (await getEngineeringRun(pool, run.id)).modelConfig,
    });
  } finally {
    for (const [, handle] of registry.entries()) await handle.destroy().catch(() => {});
    workspaces.cleanup();
    await pool.end();
    await dropMigratedDatabase(schema);
  }
}

test("implementing: the current turn finishes, then the new model continues on the same checkout before anything is verified", { skip }, async () => {
  await withRun(async (ctx) => {
    ctx.alpha.holdTurn = true;
    assert.equal((await ctx.deliver()).kind, "poll");
    await ctx.ask({ model: "gpt-5", harness: "beta" });
    await recordGuidance(ctx.pool, { engineeringRunId: ctx.run.id, actor: "op", actorPrincipalId: null, message: "use tabs" });
    assert.equal((await ctx.deliver()).kind, "poll", "mid-turn the switch waits");
    assert.deepEqual(await ctx.switches(), ["pending"]);
    assert.equal(ctx.beta.starts.length, 0);

    ctx.alpha.holdTurn = false;
    const boundary = await ctx.deliver();
    assert.deepEqual([boundary.kind, boundary.afterMs], ["poll", 0], boundary.reason);
    assert.equal(ctx.alpha.sends.length, 0, "guidance is held for the new model");
    const done = await ctx.deliver();
    assert.equal(done.to, "VERIFYING", done.reason);

    assert.deepEqual(await ctx.switches(), ["applied"]);
    const [start] = ctx.beta.starts;
    assert.match(start.prompt, /it greets/);
    assert.match(start.prompt, /gpt-5-codex worked on this task before you/);
    assert.match(start.prompt, /> alpha-1 says done/);
    assert.match(start.prompt, /use tabs/);
    assert.equal(start.baseRevision, "a".repeat(40), "the diff stays the whole change");
    assert.equal(start.route.model, "gpt-5");
    assert.equal((await listGuidance(ctx.pool, ctx.run.id, "VERIFYING"))[0].state, "delivered");

    const runs = await listAgentRuns(ctx.pool, ctx.run.id);
    assert.deepEqual(runs.map((r) => [r.workerType, r.model, r.role]), [["alpha", "gpt-5-codex", "implementer"], ["beta", "gpt-5", "implementer"]]);
    const costs = (await ctx.pool.query("select model from cost_event where kind = 'model' order by model")).rows.map((r) => r.model);
    assert.deepEqual(costs, ["gpt-5", "gpt-5-codex"], "each turn is charged to the model that took it");

    const history = await runCandidateHistory(ctx.pool, ctx.run.id);
    assert.deepEqual(history.map((c) => c.maker.model), ["gpt-5-codex", "gpt-5"]);
    assert.equal(git(ctx.remote.bare, "rev-parse", `${history[1].sha}^`), history[0].sha, "the second candidate is on top of the first");
    const author = authorFor(history, history[1].sha, { login: "windkeel", agent: "beta/gpt-5" });
    assert.deepEqual(author.commits.map((c) => c.agent), ["alpha/gpt-5-codex", "beta/gpt-5"]);

    const config = await ctx.config();
    assert.equal(config.maker.model, "gpt-5");
    assert.deepEqual(config.earlierMakers.map((m) => m.model), ["gpt-5-codex"]);
    const actions = (await ctx.pool.query("select action from audit_event where action = 'run.model_switched'")).rowCount;
    assert.equal(actions, 1);
  });
});

test("a new model that changes nothing keeps the candidate it was given", { skip }, async () => {
  await withRun(async (ctx) => {
    await ctx.ask({ model: "gpt-5", harness: "beta" });
    // Asked before the first turn: the run starts on the new model, and nobody worked before it.
    assert.equal((await ctx.deliver()).to, "VERIFYING");
    assert.equal(ctx.alpha.starts.length, 0);
    assert.doesNotMatch(ctx.beta.starts[0].prompt, /taking over/);
    assert.equal((await ctx.config()).earlierMakers, undefined);
  });
  await withRun(async (ctx) => {
    ctx.beta.idle = true;
    ctx.alpha.holdTurn = true;
    await ctx.deliver();
    await ctx.ask({ model: "gpt-5", harness: "beta" });
    ctx.alpha.holdTurn = false;
    await ctx.deliver();
    const done = await ctx.deliver();
    assert.equal(done.to, "VERIFYING", done.reason);
    assert.match(done.reason, /unchanged/);
    assert.equal((await runCandidateHistory(ctx.pool, ctx.run.id)).length, 1);
  });
});

test("a switch that can't be applied is refused with its reason and the run goes on with its model", { skip }, async () => {
  await withRun(async (ctx) => {
    ctx.alpha.holdTurn = true;
    await ctx.deliver();
    await ctx.ask({ model: "claude-opus-4-1", provider: "anthropic", harness: "beta" });
    ctx.alpha.holdTurn = false;
    await ctx.deliver();
    const done = await ctx.deliver();
    assert.equal(done.to, "VERIFYING", done.reason);
    const [item] = await listModelSwitches(ctx.pool, ctx.run.id);
    assert.equal(modelSwitchState(item, "VERIFYING"), "refused");
    assert.match(item.refusedReason, /independent/);
    assert.equal(ctx.beta.starts.length, 0);
    assert.deepEqual(await ctx.config(), CONFIG);
  });
});

test("a harness the sandbox does not have is refused before the run is touched", { skip }, async () => {
  await withRun(async (ctx) => {
    const claude = new ScriptedWorker("claude-code");
    claude.version = "0.0.1";
    claude.shared = [ctx.alpha];
    ctx.deps.workers.set("claude-code", claude);
    ctx.deps.config.makerKeyEnvVars = { anthropic: "ANTHROPIC_API_KEY" };
    ctx.deps.config.checkerModels.endpoints.push({ vendor: "google", provider: "openrouter", model: "google/gemini-2.5-pro", apiKey: "k" });
    ctx.alpha.holdTurn = true;
    await ctx.deliver();
    await ctx.ask({ model: "claude-opus-4-1", provider: "anthropic", harness: "claude-code" }, [{ model: "google/gemini-2.5-pro", provider: "openrouter" }]);
    ctx.alpha.holdTurn = false;
    await ctx.deliver();
    assert.equal((await ctx.deliver()).to, "VERIFYING");
    const [item] = await listModelSwitches(ctx.pool, ctx.run.id);
    assert.match(item.refusedReason ?? "applied", /needs the claude-code harness/);
    assert.equal(claude.starts.length, 0);
  });
});

test("repairing: the next repair is a first turn of the new model, with the packet; later repairs resume it", { skip }, async () => {
  await withRun(async (ctx) => {
    assert.equal((await ctx.deliver()).to, "VERIFYING");
    const [first] = await runCandidateHistory(ctx.pool, ctx.run.id);
    await ctx.pool.query("update engineering_run set follow_up = $2 where id = $1", [
      ctx.run.id,
      JSON.stringify({ followsRunId: ctx.run.id, branchRunId: ctx.run.id, pullNumber: 9, baseSha: null, requestedBy: "jyo", notes: "Name the constant." }),
    ]);
    await ctx.ask({ model: "gpt-5" });
    await ctx.failVerification(first.sha);

    const done = await ctx.deliver();
    assert.equal(done.to, "VERIFYING", done.reason);
    assert.equal(ctx.alpha.sends.length, 0, "the old session is not resumed");
    assert.equal(ctx.alpha.starts.length, 2, "same harness, new session");
    assert.match(ctx.alpha.starts[1].prompt, /fix ac-1 only/);
    assert.match(ctx.alpha.starts[1].prompt, /taking over/);
    assert.match(ctx.alpha.starts[1].prompt, /pull request #9[\s\S]*Name the constant\./, "a new model on a follow-up run is told what reviewers asked");
    const runs = await listAgentRuns(ctx.pool, ctx.run.id);
    assert.deepEqual(runs.map((r) => [r.model, r.role]), [["gpt-5-codex", "implementer"], ["gpt-5", "repairer"]]);
    assert.equal((await latestAppliedSwitch(ctx.pool, ctx.run.id)).agentRunId, runs[1].id);

    // A process that still holds the first model's session must not send the next repair to it.
    ctx.deps.sessions.put(ctx.run.id, { session: { id: "alpha-1" }, workerType: "alpha", resumable: true, switchId: null });
    const [, second] = await runCandidateHistory(ctx.pool, ctx.run.id);
    await ctx.failVerification(second.sha);
    assert.equal((await ctx.deliver()).to, "VERIFYING");
    assert.deepEqual(ctx.alpha.sends.map((s) => s.session), ["alpha-2"]);
    assert.equal((await listAgentRuns(ctx.pool, ctx.run.id)).at(-1).model, "gpt-5");
  });
});

test("a takeover goes first; the new model takes the turn after the hand back", { skip }, async () => {
  await withRun(async (ctx) => {
    await ctx.pool.query("update principal set github_user_id = 583231, github_login = 'octocat' where is_bootstrap");
    const principalId = (await ctx.pool.query("select id from principal where is_bootstrap")).rows[0].id;
    ctx.alpha.holdTurn = true;
    await ctx.deliver();
    await ctx.ask({ model: "gpt-5", harness: "beta" });
    await requestHumanSession(ctx.pool, {
      engineeringRunId: ctx.run.id,
      principalId,
      actor: "octocat",
      githubUserId: 583231,
      githubLogin: "octocat",
      displayName: "Octocat",
      origin: "takeover",
      requestedFrom: "IMPLEMENTING",
    });
    ctx.alpha.holdTurn = false;
    assert.equal((await ctx.deliver()).to, "HUMAN_EDITING");
    assert.deepEqual(await ctx.switches(), ["pending"]);
    await ctx.deliver();
    writeFileSync(join(ctx.workspaces.created[0].checkoutPath, "human.js"), "// person\n");
    await queueHumanIntent(ctx.pool, (await liveHumanSession(ctx.pool, ctx.run.id)).id, "handback");
    assert.equal((await ctx.deliver()).to, "IMPLEMENTING");
    const done = await ctx.deliver();
    assert.equal(done.to, "VERIFYING", done.reason);
    assert.equal(ctx.alpha.sends.length, 0);
    assert.match(ctx.beta.starts[0].prompt, /octocat took over this run/);
    const [maker] = await listWorkspaces(ctx.pool, ctx.run.id);
    assert.ok(git(ctx.remote.bare, "ls-tree", "-r", "--name-only", maker.workingBranch).includes("human.js"));
  });
});

test("the checker is independent of every maker the run has had, and none left fails the call", { skip }, async () => {
  const both = {
    ...CONFIG,
    checker: [choice("anthropic", "anthropic", "claude-sonnet-4-5"), choice("openai", "openai", "gpt-5"), choice("openrouter", "google", "google/gemini-2.5-pro")],
    earlierMakers: [choice("anthropic", "anthropic", "claude-opus-4-1")],
  };
  assert.equal(chosenCheckerIndex(both), 2);
  assert.equal(independenceOf(both), null);
  const none = { ...both, checker: both.checker.slice(0, 2) };
  assert.equal(chosenCheckerIndex(none), -1);
  assert.match(independenceOf(none), /every maker/);
  await withRun(async (ctx) => {
    await updateEngineeringRun(ctx.pool, ctx.run.id, { modelConfig: none });
    await assert.rejects(withCheckerModels(ctx.deps, ctx.run.id, async () => "used"), /every maker/);
  });
});

test("what a request resolves to: key, provider, harness and the refusals", async () => {
  const resolve = (request, current = CONFIG, harnesses = { codex: "1.0.0", "claude-code": "2.0.0" }) =>
    switchedModels(null, { organizationId: "o", current, request, harnesses, currentHasRun: true });
  const onCodex = { ...CONFIG, maker: { ...CONFIG.maker, worker: "codex", harness: { id: "codex", version: "0.9.0" } } };

  const same = await resolve({ maker: { model: "gpt-5" } }, onCodex);
  assert.deepEqual([same.maker.provider, same.maker.harness], ["openai", { id: "codex", version: "0.9.0" }], "the frozen harness version stays");
  const claude = await resolve(
    { maker: { model: "claude-opus-4-1" }, checker: [{ model: "google/gemini-2.5-pro", provider: "openrouter" }] },
    onCodex,
  );
  assert.deepEqual([claude.maker.provider, claude.maker.harness.id, claude.checker[0].vendor], ["anthropic", "claude-code", "google"]);

  const code = (expected) => (error) => error.code === expected || assert.fail(`${error.code}: ${error.message}`);
  await assert.rejects(resolve({ maker: { model: "gpt-5-codex" } }, onCodex), code("same_model"));
  await assert.rejects(resolve({ maker: { model: "claude-opus-4-1" } }, onCodex), code("no_independent_checker"));
  await assert.rejects(resolve({ maker: { model: "claude-opus-4-1" } }, onCodex, { codex: "1.0.0" }), code("harness_incompatible"));
  await assert.rejects(resolve({ maker: { model: "gpt-5", harness: "opencode" } }, onCodex), code("harness_unavailable"));
  const customer = { ...onCodex, maker: { ...onCodex.maker, keySource: "customer", credentialId: "c", credentialLabel: "prod" } };
  await assert.rejects(resolve({ maker: { model: "claude-opus-4-1" } }, customer), /name the model credential/);
});
