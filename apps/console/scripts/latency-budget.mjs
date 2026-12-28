import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");
const budget = JSON.parse(readFileSync(join(root, "latency-budget.json"), "utf8"));
const port = Number(process.env.BUDGET_PORT ?? 3197);
const base = `http://127.0.0.1:${port}`;
const samples = Number(process.env.BUDGET_SAMPLES ?? 15);

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index];
}

async function timed(path) {
  const started = performance.now();
  const response = await fetch(`${base}${path}`, { redirect: "manual" });
  const body = await response.text();
  return { ms: performance.now() - started, status: response.status, body };
}

async function scriptBytes(html) {
  const sources = [...new Set([...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1]))];
  let total = 0;
  for (const src of sources) {
    const response = await fetch(new URL(src, base));
    total += gzipSync(Buffer.from(await response.arrayBuffer())).length;
  }
  return total;
}

async function waitForServer(child) {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`next start exited with ${child.exitCode}`);
    try {
      await fetch(base);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error("next start did not answer within 60s");
}

async function main() {
  const env = { ...process.env };
  for (const key of Object.keys(env)) if (key.startsWith("WINDKEEL_API") || key.startsWith("ORQON_API")) delete env[key];
  const child = spawn("npx", ["next", "start", "--port", String(port)], { cwd: root, env, stdio: "ignore" });
  const failures = [];
  try {
    await waitForServer(child);
    for (const [path, limits] of Object.entries(budget.routes)) {
      const warm = await timed(path);
      if (warm.status !== 200) {
        failures.push(`${path}: answered ${warm.status}, not 200`);
        continue;
      }
      await timed(path);
      const times = [];
      for (let i = 0; i < samples; i += 1) times.push((await timed(path)).ms);
      const p95 = percentile(times, 95);
      const js = await scriptBytes(warm.body);
      const line = `${path}: p95 ${p95.toFixed(0)}ms (budget ${limits.p95Ms}ms), JavaScript ${(js / 1024).toFixed(0)}KB gzipped (budget ${limits.jsKb}KB)`;
      console.log(line);
      if (p95 > limits.p95Ms) failures.push(`${path}: p95 ${p95.toFixed(0)}ms is over its ${limits.p95Ms}ms budget`);
      if (js / 1024 > limits.jsKb) failures.push(`${path}: ${(js / 1024).toFixed(0)}KB of JavaScript is over its ${limits.jsKb}KB budget`);
    }
  } finally {
    child.kill("SIGTERM");
  }
  if (failures.length > 0) {
    console.error(`\nOver budget (apps/console/latency-budget.json):\n- ${failures.join("\n- ")}`);
    process.exit(1);
  }
  console.log("\nEvery route is within its budget.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exit(1);
  });
}
