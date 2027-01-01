import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { LocalExecutionEnvironment } from "../packages/verification/dist/exec/local.js";
import { loadConfig } from "../packages/verification/dist/config.js";
import { recordToolUnavailable } from "../dist/factory/agent-events.js";
import { insertAgentRun, insertEngineeringRun, insertEngineeringTask, listWorkspaces } from "../dist/factory/repositories.js";
import { loadWorkerConfig } from "../dist/factory/worker-config.js";
import { buildMakerPrompt } from "../dist/factory/workflow/handlers/implementing.js";
import { provisionWorkspace } from "../dist/factory/workspace-service.js";
import { FakeSandboxProvider } from "../dist/sandbox/fake.js";
import { loadMakerDesktopConfig, parseMakerDesktop } from "../dist/sandbox/maker-desktop/config.js";
import { MAKER_DESKTOP_PACKAGES, installMakerDesktop } from "../dist/sandbox/maker-desktop/install.js";
import { WINDKEEL_DESKTOP_SOURCE } from "../dist/sandbox/maker-desktop/windkeel-desktop-source.js";
import { installPhasePolicy } from "../dist/sandbox/network-phase.js";
import { bareFixtureRepo, FIXTURE_REPOSITORY_ID, repoRoot, seedFixtureRepository, tempDir, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

/**
 * The maker's virtual desktop (ADR-0050): the `windkeel-desktop` helper run as the agent would run it,
 * against a real app on a real virtual screen; its install, against a recording sandbox; and the
 * configuration, prompt and provisioning around it.
 */

const HELPER = join(repoRoot, "src", "sandbox", "maker-desktop", "windkeel-desktop.mjs");
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const TOOLS = ["Xvfb", "openbox", "xdotool", "wmctrl", "xwininfo", "scrot", "xterm"];
const missing = TOOLS.filter((t) => spawnSync("sh", ["-c", `command -v ${t}`]).status !== 0);
const desktopSkip = missing.length ? `the desktop tools are not installed: ${missing.join(", ")}` : false;

function desktop() {
  const out = tempDir("desktop-out");
  const state = tempDir("desktop-state");
  const run = (...args) =>
    spawnSync(process.execPath, [HELPER, ...args], {
      encoding: "utf8",
      env: { ...process.env, WINDKEEL_BROWSER_OUT: out, WINDKEEL_DESKTOP_STATE: state, WINDKEEL_DESKTOP_SCREEN: "800x600" },
      timeout: 60_000,
    });
  const ok = (...args) => {
    const result = run(...args);
    assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`);
    return result.stdout;
  };
  return { out, state, run, ok };
}

async function eventually(read, what) {
  const until = Date.now() + 10_000;
  while (Date.now() < until) {
    const value = read();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.fail(`${what} did not happen within 10s`);
}

test("the maker starts an app, types into it, clicks it and keeps a screenshot", { skip: desktopSkip }, async () => {
  const d = desktop();
  const typed = join(d.state, "typed.txt");
  const clicked = join(d.state, "clicked.bin");
  try {
    const started = d.ok("run", "--look", "--", "xterm", "-T", "Form", "-e", "sh", "-c", `read line; printf %s "$line" > '${typed}'; stty raw -echo; printf '\\033[?1000h'; printf ready > '${typed}.ready'; head -c 6 > '${clicked}'; sleep 60`);
    const [, width, height, x, y] = /window: 0x[0-9a-f]+ {2}(\d+)x(\d+) at (\d+),(\d+) {2}Form/.exec(started).map(Number);
    const look = /screenshot: (.*\.png)/.exec(started)[1];
    assert.deepEqual([...readFileSync(look).subarray(0, 8)], PNG);
    assert.ok(look.startsWith(d.state), "a look is scratch, not one of the kept screenshots");
    assert.ok(!existsSync(join(d.out, "index.jsonl")));

    d.ok("type", "héllo $(world) --look");
    d.ok("key", "Return");
    assert.equal(await eventually(() => existsSync(`${typed}.ready`) && readFileSync(typed, "utf8"), "the typed line"), "héllo $(world) --look");

    assert.ok(width > 0 && height > 0);
    d.ok("click", String(x + 5), String(y + 8));
    const report = await eventually(() => existsSync(clicked) && readFileSync(clicked).length === 6 && readFileSync(clicked), "the click");
    assert.equal(report.subarray(0, 4).toString("latin1"), "\u001b[M ", "a left-button press reached the app");
    assert.deepEqual([...report.subarray(4, 6)], [33, 33], "aimed from the reported position, it landed on the first column and row");

    assert.match(d.ok("windows"), /Form/);
    assert.match(d.ok("screenshot", "--name", "../form filled"), /not verification evidence/);
    assert.deepEqual(readdirSync(d.out).sort(), ["001-form-filled.png", "index.jsonl"]);
    const entry = JSON.parse(readFileSync(join(d.out, "index.jsonl"), "utf8"));
    assert.equal(entry.title, "Form");
    assert.equal(entry.url, null);
  } finally {
    d.ok("stop");
  }
  assert.match(d.run("click", "1", "1").stderr, /not running/);
});

test("what cannot work is refused with a reason", { skip: desktopSkip }, () => {
  const d = desktop();
  try {
    assert.match(d.run("run", "--", "windkeel-no-such-app").stderr, /could not start windkeel-no-such-app/);
    assert.match(d.run("run", "--", "sh", "-c", "echo missing libgtk >&2; exit 4").stderr, /exited 4 before it opened a window: missing libgtk/);
    assert.match(d.run("run", "--timeout", "1", "--", "sleep", "5").stderr, /no window opened within 1s/);
    assert.match(d.run("click", "800", "10").stderr, /off the 800x600 screen/);
    assert.match(d.run("key", "NotAKey").stderr, /not a key/);
    assert.match(d.run("key", "a; rm -rf /").stderr, /needs a combination/);
  } finally {
    d.ok("stop");
  }
});

test("a malformed command answers with the usage", () => {
  const result = desktop().run("fly");
  assert.equal(result.status, 64);
  assert.match(result.stderr, /usage: windkeel-desktop run/);
});

test("the embedded helper is exactly what embed.mjs renders now", async () => {
  const embed = await import("../src/sandbox/maker-desktop/embed.mjs");
  const committed = readFileSync(join(repoRoot, "src", "sandbox", "maker-desktop", "windkeel-desktop-source.ts"), "utf8");
  assert.equal(committed, embed.render(), "stale: run `npm run embed:maker-desktop` and commit the result");
  assert.equal(WINDKEEL_DESKTOP_SOURCE, readFileSync(HELPER, "utf8"));
});

test("makerDesktop is off until declared, and bad values are rejected by name", () => {
  assert.deepEqual(parseMakerDesktop(undefined), { enabled: false, rejected: [] });
  assert.deepEqual(parseMakerDesktop({}), { enabled: true, rejected: [] });
  assert.deepEqual(parseMakerDesktop({ enabled: false, screen: "1920x1080" }), { enabled: false, screen: "1920x1080", rejected: [] });
  assert.deepEqual(parseMakerDesktop({ startCommand: " npm start " }), { enabled: true, startCommand: "npm start", rejected: [] });
  const bad = parseMakerDesktop({ enabled: "yes", startCommand: "a\nb", screen: "9999x9999" });
  assert.equal(bad.enabled, false);
  assert.equal(bad.rejected.length, 3);
  assert.equal(parseMakerDesktop("on").enabled, false);
});

test("it is read from the checkout, and the verifier's configuration does not change", async () => {
  const env = new LocalExecutionEnvironment();
  const repoWith = (text) => {
    const dir = tempDir("maker-desktop-config");
    if (text !== undefined) writeFileSync(join(dir, "windkeel.config.json"), text);
    return dir;
  };
  const base = { checks: [{ name: "tests", command: "npm test" }] };
  const asked = repoWith(JSON.stringify({ ...base, makerDesktop: { startCommand: "npm start" } }));
  assert.equal((await loadMakerDesktopConfig(env, asked)).startCommand, "npm start");
  assert.equal((await loadMakerDesktopConfig(env, repoWith())).enabled, false);
  assert.equal((await loadMakerDesktopConfig(env, repoWith("{nope"))).enabled, false);
  assert.deepEqual(await loadConfig(env, asked), await loadConfig(env, repoWith(JSON.stringify(base))));
});

test("WINDKEEL_MAKER_DESKTOP is the kill switch", () => {
  const env = { DATABASE_URL: "postgres://x", WINDKEEL_REPOSITORY_URL: "https://github.com/o/r", OPENAI_API_KEY: "sk-not-a-real-key" };
  assert.equal(loadWorkerConfig(env).makerDesktop, true);
  assert.equal(loadWorkerConfig({ ...env, WINDKEEL_MAKER_DESKTOP: "off" }).makerDesktop, false);
});

test("the install phase adds only package hosts for a desktop", () => {
  const options = { ecosystems: [], systemTools: false, scanners: false };
  const off = installPhasePolicy(options).allowedDomains;
  const added = installPhasePolicy({ ...options, makerDesktop: true }).allowedDomains.filter((d) => !off.includes(d));
  assert.ok(added.includes("archive.ubuntu.com"));
  assert.ok(!added.includes("cdn.playwright.dev") && !added.includes("registry.npmjs.org"));
});

test("the maker prompt has a Desktop section only when the maker has a desktop", () => {
  const task = { title: "Add a dialog", description: "A dialog.", acceptanceCriteria: [] };
  const without = buildMakerPrompt(task);
  assert.doesNotMatch(without, /## Desktop/);
  const withIt = buildMakerPrompt(task, undefined, undefined, [], [], { helper: "/tmp/d/bin/windkeel-desktop", startCommand: "npm start" });
  assert.ok(withIt.startsWith(without));
  assert.match(withIt, /\/tmp\/d\/bin\/windkeel-desktop run --look -- npm start/);
  assert.match(withIt, /not verification evidence/);
});

function recordingSandbox({ role = "maker", answer = () => ({}) } = {}) {
  const calls = [];
  const files = new Map();
  const handle = {
    id: "recording",
    role,
    checkoutPath: "/work/repo",
    async exec(command, options = {}) {
      calls.push([command, ...(options.args ?? [])].join(" "));
      return { status: 0, signal: null, stdout: "", stderr: "", ...answer(command, options.args ?? []) };
    },
    async writeFile(path, data) {
      files.set(path, String(data));
    },
    async mkdtemp(prefix) {
      return `/scratch/${prefix}x`;
    },
  };
  return { calls, files, handle };
}

test("the install refuses a verifier and a sandbox that is not one, without running anything", async () => {
  for (const [box, isolated] of [[recordingSandbox({ role: "verifier" }), true], [recordingSandbox(), false]]) {
    assert.equal((await installMakerDesktop(box.handle, { isolated })).status, "unavailable");
    assert.equal(box.calls.length, 0);
  }
});

test("the install adds the packages, proves the desktop starts, and puts no credential in the helper", async () => {
  const box = recordingSandbox();
  const state = await installMakerDesktop(box.handle, { isolated: true, startCommand: "npm start", screen: "1024x768" });
  assert.equal(state.status, "installed");
  assert.equal(state.startCommand, "npm start");
  assert.ok(box.calls.some((c) => c.includes(`apt-get install -y --no-install-recommends ${MAKER_DESKTOP_PACKAGES.join(" ")}`)));
  assert.ok(box.calls.includes(`${state.helper} check`));
  const shim = box.files.get(state.helper);
  assert.match(shim, /WINDKEEL_BROWSER_OUT='\/work\/repo\/\.windkeel\/browser'/);
  assert.match(shim, /WINDKEEL_DESKTOP_SCREEN='1024x768'/);
  assert.doesNotMatch(shim, /KEY|TOKEN|SECRET/i);
});

test("a failed install is `unavailable` with the reason, never a throw", async () => {
  const reasonFor = async (answer) => {
    const state = await installMakerDesktop(recordingSandbox({ answer }).handle, { isolated: true });
    assert.equal(state.status, "unavailable");
    return state.reason;
  };
  assert.match(await reasonFor((command) => (command === "apt-get" ? { status: null, error: "ENOENT" } : {})), /needs an image with apt-get/);
  assert.match(await reasonFor((_c, args) => (args.includes("xvfb") ? { status: 100, stderr: "Unable to locate package" } : {})), /Unable to locate package/);
  assert.match(await reasonFor((_c, args) => (args[0] === "check" ? { status: 3, stderr: "desktop_unavailable: no screen" } : {})), /no screen/);
  assert.match(
    await reasonFor(() => {
      throw new Error("disk full");
    }),
    /disk full/,
  );
});

test("provisioning records the maker's desktop, and neither the kill switch nor a verifier gets one", { skip: process.env.TEST_DATABASE_URL ? false : "TEST_DATABASE_URL not set" }, async () => {
  const schema = `windkeel_mdesktop_${Date.now()}_${process.pid}`;
  const pool = new Pool({ connectionString: await createMigratedDatabase(schema), ...TEST_POOL, options: `-c search_path=${schema}` });
  const handles = [];
  try {
    await seedFixtureRepository(pool);
    const task = await insertEngineeringTask(pool, {
      repositoryId: FIXTURE_REPOSITORY_ID, sourceType: "local", sourceReference: "desktop", title: "t", description: "d",
      acceptanceCriteria: [], riskLevel: "low", priority: null, status: "OPEN",
    });
    const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
    const remote = bareFixtureRepo({ test: "node --test" }, { "windkeel.config.json": JSON.stringify({ makerDesktop: { startCommand: "npm start" } }) });
    const provision = async (input) => {
      const made = await provisionWorkspace(pool, new FakeSandboxProvider(), {
        engineeringRunId: run.id, repository: remote.bare, baseSha: "HEAD", installDependencies: false, installDeclaredTools: false, ...input,
      });
      handles.push(made.handle);
      return made;
    };

    const maker = await provision({ role: "maker", makerDesktop: true });
    assert.match(maker.makerDesktop.reason, /isolatedFilesystem is false/);
    const row = (await listWorkspaces(pool, run.id)).find((w) => w.id === maker.workspace.id);
    assert.deepEqual(row.makerDesktop, maker.makerDesktop);
    assert.equal((await provision({ role: "maker", makerDesktop: false })).makerDesktop, undefined);
    assert.equal((await provision({ role: "verifier", makerDesktop: true })).makerDesktop, undefined);

    const agent = await insertAgentRun(pool, { engineeringRunId: run.id, workerType: "scripted", model: "m", role: "implementer", tokenUsage: null });
    for (const type of ["desktop_unavailable", "desktop_unavailable", "browser_unavailable"]) await recordToolUnavailable(pool, run.id, agent.id, type, "no apt-get");
    const { rows } = await pool.query("select type, payload from agent_event where agent_run_id = $1 order by seq", [agent.id]);
    assert.deepEqual(rows, [
      { type: "desktop_unavailable", payload: { reason: "no apt-get" } },
      { type: "browser_unavailable", payload: { reason: "no apt-get" } },
    ]);
  } finally {
    for (const h of handles) await h.destroy().catch(() => {});
    await pool.end();
    await dropMigratedDatabase(schema);
  }
});
