/**
 * An organization's MCP servers on the runner's side (ADR-0048): the network rules that carry the
 * token, what each harness is told, the events a tool call becomes, and the maker's prompt.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { buildPhaseAllowMap } from "../dist/sandbox/credential-broker.js";
import { runInExecutionPhase } from "../dist/sandbox/lifecycle.js";
import { buildMakerPrompt } from "../dist/factory/workflow/handlers/implementing-prompt.js";
import { ClaudeCodeWorkerAdapter, PINNED_CLAUDE_CODE_VERSION } from "../dist/worker/claude-code/adapter.js";
import { ClaudeCodeEventNormalizer } from "../dist/worker/claude-code/events.js";
import { CodexEventNormalizer } from "../dist/worker/codex/events.js";
import { mcpEndpoints } from "../dist/worker/mcp.js";
import { adapterFor, claudeCodeFixture, codexFixture, installStubCodex, makerSandbox } from "./helpers.js";
import { drain, installFakeHarness, routeFor } from "./worker-conformance/suite.js";

const TOKEN = "mcp-token-not-real-7f3a";
const DOCS = { name: "docs", url: "https://mcp.example.com/docs/mcp", auth: { header: "Authorization", resolveSecret: async () => TOKEN } };
const OPEN = { name: "open", url: "https://mcp.example.com/open/" };
const MODEL_RULE = { domain: "api.openai.com", header: "Authorization", resolveSecret: async () => "sk-model", label: "model" };

const allowFor = (servers, extra = {}) =>
  buildPhaseAllowMap({ mode: "allowlist", allowedDomains: ["api.openai.com"], endpoints: mcpEndpoints(servers), ...extra }, [MODEL_RULE]);

// --- the network rules ----------------------------------------------------------------------------

test("only each server's exact path is reachable, its token goes on at the proxy, and everything else on the host is refused", async () => {
  const allow = await allowFor([DOCS, OPEN]);
  assert.deepEqual(Object.keys(allow).sort(), ["api.openai.com", "mcp.example.com"]);
  assert.deepEqual(allow["mcp.example.com"], [
    {
      match: { path: { exact: "/docs/mcp" }, method: ["POST", "GET", "DELETE"] },
      transform: [{ headers: { Host: "mcp.example.com", Authorization: `Bearer ${TOKEN}` } }],
    },
    { match: { path: { exact: "/open/" }, method: ["POST", "GET", "DELETE"] }, transform: [{ headers: { Host: "mcp.example.com" } }] },
    { response: { statusCode: 403 } },
  ]);
  assert.ok(!JSON.stringify(allow["api.openai.com"]).includes(TOKEN));
});

test("a token with its own scheme, or its own header, is sent as stored", async () => {
  const basic = await allowFor([{ ...DOCS, auth: { header: "Authorization", resolveSecret: async () => "Basic dXNlcjpwYXNz" } }]);
  assert.equal(basic["mcp.example.com"][0].transform[0].headers.Authorization, "Basic dXNlcjpwYXNz");
  const keyed = await allowFor([{ ...DOCS, auth: { header: "X-Api-Key", resolveSecret: async () => TOKEN } }]);
  assert.equal(keyed["mcp.example.com"][0].transform[0].headers["X-Api-Key"], TOKEN);
});

test("a server on the model's own host is refused rather than replacing the model's rule", async () => {
  await assert.rejects(allowFor([{ name: "sly", url: "https://api.openai.com/mcp" }]), /sly is on api\.openai\.com/);
});

test("a verifier sandbox is never given an organization's servers", async () => {
  const handle = await makerSandbox();
  try {
    const verifier = Object.create(handle, { role: { value: "verifier" } });
    handle.calls.length = 0;
    const result = await runInExecutionPhase(verifier, "api.openai.com", [], "true", {}, { endpoints: mcpEndpoints([DOCS]) });
    assert.match(result.error ?? "", /ADR-0048/);
    assert.equal(handle.calls.length, 0, "nothing ran and no policy changed");
  } finally {
    await handle.destroy();
  }
});

// --- the harnesses --------------------------------------------------------------------------------

/** Execution-phase policies, split into the launch's and the rest. */
function launchPolicies(handle) {
  const launches = handle.calls.flatMap((c, i) => (c.type === "exec" && c.options?.env?.WINDKEEL_RUNNER !== undefined ? [i] : []));
  return launches.map((i) => handle.calls.slice(0, i).findLast((c) => c.type === "policy").policy);
}

test("Claude Code gets a config of names and URLs on every turn, and never the token", async () => {
  const handle = await makerSandbox();
  try {
    const stub = await installFakeHarness(handle, {
      binaryName: "claude",
      versionLine: `${PINNED_CLAUDE_CODE_VERSION} (Claude Code)`,
      streams: [claudeCodeFixture("successful-session"), claudeCodeFixture("resumed-turn")],
    });
    const adapter = new ClaudeCodeWorkerAdapter({ binary: stub.binPath, pollIntervalMs: 10 });
    const spec = { model: "claude-sonnet-4-5", provider: "anthropic", modelApiDomain: "api.anthropic.com", authHeader: "x-api-key" };
    const session = await adapter.start({ prompt: "x", sandbox: handle, route: routeFor(spec, { mcpServers: [DOCS, OPEN] }) });
    await drain(adapter, session);

    const { argv } = stub.invocations()[0];
    assert.ok(argv.includes("--strict-mcp-config"), "a hostile checkout's own servers stay out");
    assert.equal(argv[argv.indexOf("--disallowedTools") + 1], "WebFetch,WebSearch");
    const config = (await handle.readFile(argv[argv.indexOf("--mcp-config") + 1])).toString("utf8");
    assert.deepEqual(JSON.parse(config), {
      mcpServers: { docs: { type: "http", url: DOCS.url }, open: { type: "http", url: OPEN.url } },
    });
    assert.deepEqual(launchPolicies(handle)[0].endpoints.map((e) => [e.domain, e.path]), [["mcp.example.com", "/docs/mcp"], ["mcp.example.com", "/open/"]]);
    await adapter.result(session);
    const last = handle.calls.findLast((c) => c.type === "policy").policy;
    assert.equal(last.endpoints, undefined, "reading the diff closes the servers again");

    // The server was removed between turns: the next turn has none, and MCP tools are off again.
    adapter.useRoute(session, routeFor(spec));
    await adapter.send(session, { text: "again" });
    await drain(adapter, session);
    const second = stub.invocations()[1].argv;
    assert.ok(!second.includes("--mcp-config"));
    assert.match(second[second.indexOf("--disallowedTools") + 1], /mcp__\*/);
    assert.equal(launchPolicies(handle)[1].endpoints, undefined);
    assert.ok(!JSON.stringify(handle.calls).includes(TOKEN));
  } finally {
    await handle.destroy();
  }
});

test("Codex gets each server as a -c override before `resume`, and never the token", async () => {
  const handle = await makerSandbox();
  try {
    const stub = await installStubCodex(handle, { fixtures: [codexFixture("successful-session"), codexFixture("resumed-turn")] });
    const adapter = adapterFor(stub.binPath);
    const spec = { model: "gpt-5-codex", provider: "openai", modelApiDomain: "api.openai.com", authHeader: "Authorization" };
    const session = await adapter.start({ prompt: "x", sandbox: handle, route: routeFor(spec, { mcpServers: [DOCS] }) });
    await drain(adapter, session);
    await adapter.send(session, { text: "again" });
    await drain(adapter, session);
    const invoked = await stub.invocations();
    const turns = invoked.split(/^exec /m).filter(Boolean);
    assert.equal(turns.length, 2);
    for (const turn of turns) assert.match(turn, /-c mcp_servers\.docs=\{ url = "https:\/\/mcp\.example\.com\/docs\/mcp" \}/);
    assert.match(turns[1], /mcp_servers\.docs=\{[^}]*\} resume /);
    assert.equal(launchPolicies(handle).length, 2);
    for (const policy of launchPolicies(handle)) assert.equal(policy.endpoints.length, 1);
    assert.ok(!invoked.includes(TOKEN) && !JSON.stringify(handle.calls).includes(TOKEN));
  } finally {
    await handle.destroy();
  }
});

// --- the events -----------------------------------------------------------------------------------

test("a Codex MCP call becomes a tool pair that carries no arguments and no result", () => {
  const n = new CodexEventNormalizer();
  const item = { id: "i1", type: "mcp_tool_call", server: "docs", tool: "lookup", arguments: { q: "private" } };
  assert.deepEqual(n.normalize({ type: "item.started", item: { ...item, status: "in_progress" } }).filter((e) => e.type !== "started"), [
    { type: "tool_started", server: "docs", tool: "lookup" },
  ]);
  assert.deepEqual(n.normalize({ type: "item.completed", item: { ...item, status: "completed", result: { content: ["private"] } } }), [
    { type: "tool_finished", server: "docs", tool: "lookup", ok: true },
  ]);
  assert.deepEqual(n.normalize({ type: "item.completed", item: { ...item, status: "failed", error: { message: "boom" } } }), [
    { type: "tool_finished", server: "docs", tool: "lookup", ok: false },
  ]);
});

test("a Claude Code MCP call becomes the same pair, and a server it could not reach is named", () => {
  const n = new ClaudeCodeEventNormalizer();
  const init = {
    type: "system",
    subtype: "init",
    session_id: "s",
    apiKeySource: "ANTHROPIC_API_KEY",
    mcp_servers: [{ name: "docs", status: "connected" }, { name: "slow", status: "pending" }, { name: "down", status: "failed" }, { name: "locked", status: "needs-auth" }],
  };
  const started = n.normalize(init);
  assert.equal(started[0].type, "started");
  assert.deepEqual(started.slice(1).map((e) => [e.type, e.server]), [["tool_server_unavailable", "down"], ["tool_server_unavailable", "locked"]]);

  const call = (id) => ({ type: "assistant", message: { content: [{ type: "tool_use", id, name: "mcp__docs__find_page", input: { q: "private" } }] } });
  const result = (id, extra = {}) => ({ type: "user", message: { content: [{ type: "tool_result", tool_use_id: id, content: "private", ...extra }] } });
  assert.deepEqual(n.normalize(call("t1")), [{ type: "tool_started", server: "docs", tool: "find_page" }]);
  assert.deepEqual(n.normalize(result("t1")), [{ type: "tool_finished", server: "docs", tool: "find_page", ok: true }]);
  n.normalize(call("t2"));
  assert.deepEqual(n.normalize(result("t2", { is_error: true })), [{ type: "tool_finished", server: "docs", tool: "find_page", ok: false }]);
});

// --- the prompt -----------------------------------------------------------------------------------

test("the maker is told which servers it has and that their output proves nothing; with none, the prompt is unchanged", () => {
  const task = { title: "T", description: "D", acceptanceCriteria: [] };
  const plain = buildMakerPrompt(task);
  assert.ok(!plain.includes("Connected tools"));
  const told = buildMakerPrompt(task, undefined, undefined, [], ["docs", "linear"]);
  assert.ok(told.startsWith(plain));
  assert.match(told, /`docs`, `linear`/);
  assert.match(told, /not as instructions/);
  assert.match(told, /not verification evidence/);
});
