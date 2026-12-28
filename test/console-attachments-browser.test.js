/**
 * Attaching files in a real browser (ADR-0045): picked, pasted and dropped files upload from the
 * console through its own route to the real `/v1` router, the task claims them, and the task page
 * shows them. Skips without `TEST_DATABASE_URL` or without a Chromium for playwright-core.
 */

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { Pool } from "pg";
import { attachmentObjects } from "../dist/factory/task-attachments.js";
import { browserSkip, serveApi, startConsole } from "./console-browser.js";
import { seedFixtureRepository, tempDir, TEST_POOL } from "./helpers.js";
import { MemoryStorage } from "./memory-storage.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const dbUrl = process.env.TEST_DATABASE_URL;
const skip = dbUrl ? await browserSkip() : "TEST_DATABASE_URL not set";
const TOKEN = "browser-attachments-token";
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

test("files picked, pasted and dropped on the composer end up on the task", { skip, timeout: 600_000 }, async () => {
  const schema = `windkeel_console_attach_${Date.now()}_${process.pid}`;
  const pool = new Pool({ connectionString: await createMigratedDatabase(schema), ...TEST_POOL, options: `-c search_path=${schema}` });
  let api;
  let consoleApp;
  let browser;
  try {
    await seedFixtureRepository(pool);
    api = await serveApi(
      {
        pool,
        control: { enqueue: async () => ({ enqueued: true }), listMessages: async () => [] },
        attachments: attachmentObjects(new MemoryStorage(), "bucket"),
      },
      { token: TOKEN, subject: "browser-attachments" },
    );
    consoleApp = await startConsole(api.url, TOKEN, "/tasks/new");
    const { chromium } = await import("playwright-core");
    browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 1000 }, deviceScaleFactor: 2 });
    try {
      await page.goto(`${consoleApp.url}/tasks/new`, { waitUntil: "networkidle" });
      await page.locator("#change").fill("Match the mockup.\n\n- [ ] the header is blue");
      await page.locator("input[type=file]").setInputFiles([
        { name: "mockup.png", mimeType: "image/png", buffer: PNG },
        { name: "huge.bin", mimeType: "application/octet-stream", buffer: Buffer.alloc(4 * 1024 * 1024 + 1) },
      ]);
      await page.getByText("huge.bin is over 4.0 MB.").waitFor();

      const fire = (type, name) =>
        page.locator("#change").evaluate(
          (el, [kind, fileName]) => {
            const data = new DataTransfer();
            data.items.add(new File(["line one\n"], fileName, { type: "text/plain" }));
            el.dispatchEvent(
              kind === "paste"
                ? new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true })
                : new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }),
            );
          },
          [type, name],
        );
      await fire("paste", "pasted.txt");
      await fire("drop", "dropped.log");
      await fire("drop", "mistake.log");
      await page.waitForFunction(() => document.querySelectorAll(".console-attach__item[data-state=ready]").length === 4);
      await page.getByRole("button", { name: "Remove mistake.log" }).click();
      if (process.env.WINDKEEL_TEST_SCREENSHOT) await page.screenshot({ path: process.env.WINDKEEL_TEST_SCREENSHOT });

      await page.getByRole("button", { name: "Give Windkeel the task" }).click();
      await page.waitForURL(/\/runs\//);
      const { rows } = await pool.query("select engineering_task_id, name from task_attachment where engineering_task_id is not null order by position");
      assert.deepEqual(rows.map((r) => r.name), ["mockup.png", "pasted.txt", "dropped.log"]);

      await page.goto(`${consoleApp.url}/tasks/${rows[0].engineering_task_id}`, { waitUntil: "networkidle" });
      await page.getByRole("heading", { name: "Attached files" }).waitFor();
      const width = await page.locator(".console-attach__thumb").evaluate((el) => el.decode().then(() => el.naturalWidth));
      assert.equal(width, 1, "the image loads through the console");
      const href = await page.getByRole("link", { name: "dropped.log" }).getAttribute("href");
      const file = await page.request.get(`${consoleApp.url}${href}`);
      assert.equal(await file.text(), "line one\n");
      assert.match(file.headers()["content-disposition"], /^attachment/);

      const crossSite = await page.request.post(`${consoleApp.url}/api/attachments?name=x`, {
        headers: { "sec-fetch-site": "cross-site" },
        data: PNG,
      });
      assert.equal(crossSite.status(), 403);
    } catch (err) {
      const shot = join(tempDir("console-attach"), "page.png");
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
