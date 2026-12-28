/**
 * Clicking a page element to send it to the agent (ADR-0035, amended 2026-12-26), in a real browser.
 *
 * The screenshot and its element list are the maker helper's own, taken of a small page, so what is
 * clicked is what `windkeel-browse` recorded. The console runs against the real `/v1` router and real
 * Postgres; only the run control is a recorder. Skips without `TEST_DATABASE_URL` or a Chromium.
 */

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { insertAgentRun, insertEngineeringRun, insertEngineeringTask } from "../dist/factory/repositories.js";
import { makerScreenshotObjectKey } from "../dist/factory/maker-screenshots.js";
import { browserSkip, serveApi, startConsole } from "./console-browser.js";
import { repoRoot, seedFixtureRepository, tempDir, TEST_POOL } from "./helpers.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? await browserSkip() : "TEST_DATABASE_URL not set";

const REPO_ID = "11111111-1111-1111-1111-111111111111";
const TOKEN = "browser-picker-token";
const SHA = "d".repeat(64);
const BARE_SHA = "e".repeat(64);
const PAGE = `<!doctype html><title>Shop</title><style>body{margin:0;font:16px sans-serif;background:#fff}
main{padding:40px}article{border:1px solid #bbb;border-radius:8px;padding:24px;width:420px}
button{background:#2457d6;color:#fff;border:0;border-radius:6px;padding:12px 20px;font-size:16px}</style>
<main><h1>Your cart</h1><article><h2>Blue mug</h2><p>One item, 12 euros</p>
<button id="checkout" aria-label="Check out <img src=x onerror=window.__pwned=1>">Check out</button></article></main>`;

async function capture() {
  const site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(PAGE));
  await new Promise((resolve) => site.listen(0, "127.0.0.1", resolve));
  const out = tempDir("picker-shot");
  try {
    const helper = join(repoRoot, "src", "sandbox", "maker-browser", "windkeel-browse.mjs");
    const status = await new Promise((resolve) => {
      spawn(process.execPath, [helper, "screenshot", `http://127.0.0.1:${site.address().port}/`, "--name", "cart"], {
        env: { ...process.env, WINDKEEL_BROWSER_OUT: out },
        stdio: "ignore",
      }).on("close", resolve);
    });
    assert.equal(status, 0);
  } finally {
    await new Promise((resolve) => site.close(resolve));
  }
  return { png: readFileSync(join(out, "001-cart.png")), elements: readFileSync(join(out, "001-cart.elements.json")) };
}

test("a person clicks an element on a maker screenshot and the agent gets the request and the element", { skip, timeout: 600_000 }, async () => {
  const shot = await capture();
  const schema = `windkeel_console_picker_${Date.now()}_${process.pid}`;
  const schemaDbUrl = await createMigratedDatabase(schema);
  const pool = new Pool({ connectionString: schemaDbUrl, ...TEST_POOL, options: `-c search_path=${schema}` });
  let api;
  let consoleApp;
  let browser;
  try {
    await seedFixtureRepository(pool, REPO_ID);
    const task = await insertEngineeringTask(pool, {
      repositoryId: REPO_ID,
      sourceType: "github_issue",
      sourceReference: "acme/widgets#12",
      title: "Add a cart page",
      description: "- [ ] the cart shows items",
      acceptanceCriteria: [],
      riskLevel: "low",
      priority: null,
      status: "OPEN",
    });
    const run = await insertEngineeringRun(pool, { taskId: task.id, spendCapUsd: 25, wallClockCapSeconds: 7200 });
    await pool.query("update engineering_run set status = 'IMPLEMENTING' where id = $1", [run.id]);
    const agent = await insertAgentRun(pool, { engineeringRunId: run.id, workerType: "scripted", model: "m", role: "implementer", tokenUsage: null });
    for (const [sha, name] of [[SHA, "cart"], [BARE_SHA, "older"]]) {
      await pool.query(
        `insert into maker_screenshot (engineering_run_id, agent_run_id, sha256, object_key, bytes, name, url)
         values ($1, $2, $3, $4, $5, $6, 'http://localhost:3000/cart')`,
        [run.id, agent.id, sha, makerScreenshotObjectKey(run.id, sha), shot.png.length, name],
      );
    }
    const guided = [];
    const fixes = [];
    api = await serveApi(
      {
        pool,
        control: {
          listMessages: async () => [],
          message: async (_run, message) => (guided.push(message), { outcome: "queued" }),
          fix: async (_run, _actor, _principal, notes) => (fixes.push(notes), { outcome: "refused", code: "not_fixable", reason: "The pull request was closed." }),
        },
        makerScreenshots: {
          read: async () => shot.png,
          readElements: async (_run, sha) => (sha === SHA ? shot.elements : Promise.reject(new Error("none"))),
        },
      },
      { token: TOKEN, subject: "browser-picker" },
    );
    consoleApp = await startConsole(api.url, TOKEN, `/runs/${run.id}?tab=browser`);
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } });
    const shots = process.env.WINDKEEL_PICKER_SHOTS;
    const picture = async (name) => (shots ? page.screenshot({ path: join(shots, `${name}.png`) }) : undefined);
    try {
      await page.goto(`${consoleApp.url}/runs/${run.id}?tab=browser`, { waitUntil: "networkidle" });
      const pickButtons = page.locator("[data-pick-element]");
      await pickButtons.nth(1).click();
      await page.getByText("This screenshot was taken without a list of the page's elements").waitFor();

      await pickButtons.first().click();
      const surface = page.locator("[data-picker-page]:visible");
      const image = surface.locator("img");
      await image.evaluate((el) => el.complete || new Promise((r) => (el.onload = r)));
      const settled = () => page.locator(".console-picker[open]").evaluate((el) => Promise.all(el.getAnimations().map((a) => a.finished)));
      await settled();
      const target = JSON.parse(shot.elements).elements.find((e) => e.selector === "#checkout");
      const box = await image.boundingBox();
      const at = { x: ((target.x + target.width / 2) / 1280) * box.width, y: ((target.y + target.height / 2) / 800) * box.height };
      await surface.hover({ position: at });
      assert.match(await page.locator("[data-picker-name]").innerText(), /button “Check out.*#checkout/);
      const outline = await page.locator(".console-picker__box").boundingBox();
      assert.ok(Math.abs(outline.x - (box.x + (target.x / 1280) * box.width)) < 2, "the outline sits on the element");
      await picture("picker");
      await surface.click({ position: at });

      const tray = page.locator("[data-element-notes]");
      await tray.waitFor();
      assert.equal(await page.evaluate(() => window.__pwned), undefined, "the page's text is text");
      assert.equal(await page.evaluate(() => document.activeElement?.tagName), "TEXTAREA", "ready to type");
      const send = tray.getByRole("button", { name: /to the agent/ });
      assert.equal(await send.isDisabled(), true, "nothing to send until something is asked");
      await page.keyboard.type("Make this full width");

      await pickButtons.first().click();
      const list = page.locator(".console-picker[open] select");
      await list.selectOption({ label: "h1 “Your cart”" });
      await page.locator(".console-picker[open]").getByRole("button", { name: "Use this" }).click();
      await tray.locator("textarea").nth(1).fill("Say Basket");
      await picture("notes");

      await page.reload({ waitUntil: "networkidle" });
      assert.equal(await tray.locator("textarea").count(), 2, "unsent notes survive a reload");
      await tray.getByRole("button", { name: "Send 2 notes to the agent" }).click();
      await page.getByText("Queued. Windkeel gets it as its next turn").first().waitFor();
      assert.equal(await tray.count(), 0);
      assert.equal(guided.length, 1, "one message for all the notes");
      assert.match(guided[0], /^1\. Make this full width\n {3}Element: button “Check out[^\n]* on http:\/\/localhost:3000\/cart\n {3}Selector: #checkout$/m);
      assert.match(guided[0], /^2\. Say Basket\n {3}Element: h1 “Your cart”/m);

      await pool.query("update engineering_run set status = 'WAITING_FOR_HUMAN', pr_number = 12 where id = $1", [run.id]);
      await page.reload({ waitUntil: "networkidle" });
      await pickButtons.first().click();
      await surface.click({ position: at });
      await tray.locator("textarea").fill("Darker");
      await tray.getByRole("button", { name: "Fix 1 note" }).click();
      await page.getByText("The pull request was closed.").first().waitFor();
      assert.match(fixes[0], /1\. Darker/);
      assert.equal(await tray.locator("textarea").inputValue(), "Darker", "a refused send keeps the note");
    } catch (err) {
      const file = join(tempDir("console-picker"), "page.png");
      await page.screenshot({ path: file, fullPage: true }).catch(() => {});
      throw new Error(`${err instanceof Error ? err.stack : err}\n(screenshot: ${file})`);
    }
  } finally {
    await browser?.close();
    await consoleApp?.stop();
    await api?.close();
    await pool.end();
    await dropMigratedDatabase(schema);
  }
});
