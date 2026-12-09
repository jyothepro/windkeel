/**
 * Three console features in a real browser, against the real `/v1` router and real Postgres:
 *
 * - a line comment left on a live run's diff becomes guidance with an anchor, listed under the
 *   conversation with the place it was left (inspired by inline review comments in T3 Code and
 *   Orca's "annotate element");
 * - a task with several runs gets a table comparing them (inspired by Orca running two makers on
 *   the same task and comparing the results);
 * - a prompt link prefills the new-task form, and the form copies itself back out as one
 *   (inspired by T3 Code's prompt links).
 *
 * Skips without `TEST_DATABASE_URL` or without a Chromium for playwright-core.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { apiControl } from "../apps/ingress/dist/src/api/control.js";
import { insertAgentRun, insertEngineeringRun, insertEngineeringTask, updateAgentRun } from "../dist/factory/repositories.js";
import { advanceRun } from "../dist/factory/run-service.js";
import { browserSkip, serveApi, startConsole } from "./console-browser.js";
import { seedFixtureRepository, tempDir, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? await browserSkip() : "TEST_DATABASE_URL not set";

const REPO_ID = "11111111-1111-1111-1111-111111111111";
const REPO_NAME = "jyothepro/windkeel-fixture-11111111";
const TOKEN = "browser-line-comments-token";
const SHA = "abcdef1234567890abcdef1234567890abcdef12";
const PATCH = [
  "diff --git a/src/cart.ts b/src/cart.ts",
  "index 1111111..2222222 100644",
  "--- a/src/cart.ts",
  "+++ b/src/cart.ts",
  "@@ -1,3 +1,4 @@",
  " export function total(items) {",
  "-  var sum = 0;",
  "+  let sum = 0;",
  "+  for (const item of items) sum += item.price;",
  "   return sum;",
  "",
].join("\n");

test("line comments, run comparison and prompt links work in the console", { skip, timeout: 600_000 }, async (t) => {
  const schema = `windkeel_console_comments_${Date.now()}_${process.pid}`;
  const schemaDbUrl = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: schemaDbUrl, ...TEST_POOL, options: `-c search_path=${schema}` });

  let api;
  let consoleApp;
  let browser;
  try {
    await seedFixtureRepository(pool, REPO_ID);
    const task = await insertEngineeringTask(pool, {
      repositoryId: REPO_ID,
      sourceType: "api",
      sourceReference: "console",
      title: "Sum the cart",
      description: "The cart total adds every item's price.\n\nDone when: total() sums prices.",
      acceptanceCriteria: [],
      riskLevel: "high",
      priority: null,
      status: "OPEN",
    });

    const first = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
    const firstAgent = await insertAgentRun(pool, { engineeringRunId: first.id, workerType: "codex", model: "gpt-6", role: "implementer", tokenUsage: null });
    await updateAgentRun(pool, firstAgent.id, { startedAt: new Date(Date.UTC(2026, 11, 1, 0, 0)) });
    await advanceRun(pool, first.id, "CLASSIFYING", "seed");
    await advanceRun(pool, first.id, "CANCELLED", "seed");

    const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
    for (const next of ["CLASSIFYING", "PLANNING", "PROVISIONING", "IMPLEMENTING"]) await advanceRun(pool, run.id, next, "seed");
    const agent = await insertAgentRun(pool, { engineeringRunId: run.id, workerType: "claude-code", model: "claude-opus-5-5", role: "implementer", tokenUsage: null });
    await updateAgentRun(pool, agent.id, {
      startedAt: new Date(Date.UTC(2026, 11, 1, 1, 0)),
      result: { candidate: { candidateSha: SHA, workingBranch: "windkeel/x", diffRef: `evidence/${run.id}/candidate/${SHA}`, diffTruncated: false, filesChanged: ["src/cart.ts"], empty: false } },
    });

    api = await serveApi(
      {
        pool,
        control: apiControl({ pool, control: { cancel: async () => {}, signal: async () => {} }, github: {} }),
        evidence: {
          list: async () => [],
          presign: async () => "https://example.test/x",
          read: async () => Buffer.from(PATCH),
        },
      },
      { token: TOKEN, subject: "browser-comments" },
    );
    consoleApp = await startConsole(api.url, TOKEN, `/runs/${run.id}?tab=changes`);
    t.diagnostic("console ready");
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch();
    const context = await browser.newContext({ viewport: { width: 1280, height: 1000 } });
    await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: consoleApp.url });
    const page = await context.newPage();
    try {
      // --- a line comment on the diff ---------------------------------------------------------
      await page.goto(`${consoleApp.url}/runs/${run.id}?tab=changes`, { waitUntil: "networkidle" });
      assert.equal(await page.getByText("Showing fixtures").count(), 0, "the console is reading the real API");
      await page.locator("[data-diff-commentable]").waitFor();

      const button = page.getByRole("button", { name: "Comment on src/cart.ts line 3" });
      await button.click();
      const form = page.getByRole("form", { name: "Comment on src/cart.ts line 3" });
      await form.locator("textarea").fill("Name this `total`, and keep it a const.");
      await form.getByRole("button", { name: "Comment" }).click();
      await page.locator("[data-comment-queued]").waitFor();
      assert.match(await page.locator("[data-comment-queued]").innerText(), /line 3 queued/);

      const { rows } = await pool.query("select message, anchor from run_guidance where engineering_run_id = $1", [run.id]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].message, "Name this `total`, and keep it a const.");
      assert.deepEqual(rows[0].anchor, { path: "src/cart.ts", line: 3, excerpt: "  for (const item of items) sum += item.price;", candidateSha: SHA });

      assert.equal(await page.getByRole("button", { name: /Comment on src\/cart\.ts line/ }).count(), 4, "only lines in the new file take a comment");

      await page.reload({ waitUntil: "networkidle" });
      const anchorLabel = page.locator("[data-guidance-anchor]");
      await anchorLabel.waitFor();
      assert.equal((await anchorLabel.innerText()).trim(), "on src/cart.ts:3");

      // A finished run's diff takes no comments.
      await page.goto(`${consoleApp.url}/runs/${first.id}?tab=changes`, { waitUntil: "networkidle" });
      assert.equal(await page.locator("[data-diff-commentable]").count(), 0);

      // --- comparing a task's runs ------------------------------------------------------------
      await page.goto(`${consoleApp.url}/tasks/${task.id}`, { waitUntil: "networkidle" });
      const table = page.getByRole("table", { name: "Runs compared" });
      await table.waitFor();
      const compared = await table.locator("tbody tr").allInnerTexts();
      assert.equal(compared.length, 2);
      assert.match(compared[0], /Run 1[\s\S]*codex · gpt-6/);
      assert.match(compared[1], /Run 2[\s\S]*claude-code · claude-opus-5-5/);
      assert.equal(await table.locator(`a[href="/runs/${run.id}"]`).count(), 1);

      // --- prompt links -----------------------------------------------------------------------
      const similar = page.locator("[data-file-similar]");
      await similar.click();
      await page.waitForURL(/\/tasks\/new\?/);
      await page.locator("#change").waitFor();
      assert.equal(await page.locator("#change").inputValue(), "The cart total adds every item's price.\n\nDone when: total() sums prices.");
      assert.equal(await page.locator("#title").inputValue(), "Sum the cart");
      assert.equal(await page.locator("#repositoryId").inputValue(), REPO_ID);
      assert.equal(await page.locator("input[name=riskLevel][value=high]").isChecked(), true);

      const link = new URL("/tasks/new", consoleApp.url);
      link.searchParams.set("repository", REPO_NAME);
      link.searchParams.set("change", "Add a cart badge");
      link.searchParams.set("link", "https://github.com/jyothepro/windkeel-fixture-11111111/issues/7");
      link.searchParams.set("risk", "routine");
      link.searchParams.set("playbook", "no-such-playbook");
      await page.goto(link.toString(), { waitUntil: "networkidle" });
      assert.equal(await page.locator("#change").inputValue(), "Add a cart badge");
      assert.equal(await page.locator("#link").inputValue(), "https://github.com/jyothepro/windkeel-fixture-11111111/issues/7");
      assert.equal(await page.locator("input[name=riskLevel][value=low]").isChecked(), true);
      assert.match(await page.locator("[data-prompt-link-notes]").innerText(), /no playbook called "no-such-playbook"/);

      await page.locator("#change").fill("Add a cart badge that shows the count");
      await page.locator("[data-copy-prompt-link]").click();
      const copied = await page.locator("[data-prompt-link]").getAttribute("data-prompt-link");
      const back = new URL(copied);
      assert.equal(back.pathname, "/tasks/new");
      assert.equal(back.searchParams.get("change"), "Add a cart badge that shows the count");
      assert.equal(back.searchParams.get("repository"), REPO_NAME);
      assert.equal(back.searchParams.get("risk"), "low");
      assert.equal(await page.evaluate(() => navigator.clipboard.readText()), copied, "the link is on the clipboard");

      const tasks = await pool.query("select count(*)::int as n from engineering_task");
      assert.equal(tasks.rows[0].n, 1, "opening a prompt link files nothing");
    } catch (err) {
      const shot = join(tempDir("console-comments"), "page.png");
      await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
      throw new Error(`${err instanceof Error ? err.message : err}\n(screenshot: ${shot})`);
    }
  } finally {
    await browser?.close();
    await consoleApp?.stop();
    await api?.close();
    await pool.end();
    await dropMigratedDatabase(schema);
  }
});
