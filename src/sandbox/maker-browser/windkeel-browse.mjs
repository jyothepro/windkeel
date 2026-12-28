#!/usr/bin/env node

import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { join, resolve } from "node:path";

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "0.0.0.0", "[::1]", "::1"]);
const MAX_CONSOLE_ERRORS = 20;
const MAX_TEXT = 500;
const MAX_ELEMENTS = 600;
const ELEMENTS_TIMEOUT_MS = 5_000;

const out = resolve(process.env.WINDKEEL_BROWSER_OUT || join(process.cwd(), ".windkeel", "browser"));

function fail(code, message) {
  process.stderr.write(`windkeel-browse: ${message}\n`);
  process.exit(code);
}

function localUrl(raw) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "http:") return null;
  if (url.username || url.password) return null;
  return LOCAL_HOSTS.has(url.hostname) ? url : null;
}

function cut(text) {
  const s = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ");
  return s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT - 1)}…` : s;
}

function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--") {
      flags["--"] = argv.slice(i + 1);
      break;
    }
    if (arg === "--full-page") flags.fullPage = true;
    else if (arg === "--name" || arg === "--wait-for" || arg === "--viewport" || arg === "--port" || arg === "--timeout") {
      const value = argv[++i];
      if (value === undefined) fail(64, `${arg} needs a value`);
      flags[arg.slice(2)] = value;
    } else if (arg.startsWith("--")) fail(64, `unknown option ${arg}`);
    else positional.push(arg);
  }
  return { positional, flags };
}

async function chromium() {
  try {
    return (await import("playwright-core")).chromium;
  } catch (error) {
    fail(3, `browser_unavailable: playwright-core is not installed (${cut(error?.message)})`);
  }
}

function collectElements({ max, fullPage }) {
  const line = (value, limit) => {
    const s = String(value ?? "").replace(/\s+/g, " ").trim();
    return s.length > limit ? `${s.slice(0, limit - 1)}…` : s;
  };
  const matchesOnce = (selector) => {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  };
  const ownSelector = (el) => {
    if (el.id && matchesOnce(`#${CSS.escape(el.id)}`)) return `#${CSS.escape(el.id)}`;
    for (const name of ["data-testid", "data-test", "data-cy"]) {
      const value = el.getAttribute(name);
      if (value && matchesOnce(`[${name}=${JSON.stringify(value)}]`)) return `[${name}=${JSON.stringify(value)}]`;
    }
    return null;
  };
  const selectorOf = (el) => {
    const steps = [];
    for (let at = el; at && at !== document.documentElement; at = at.parentElement) {
      const own = ownSelector(at);
      if (own) return [own, ...steps].join(" > ");
      const tag = CSS.escape(at.localName);
      const twins = at.parentElement ? [...at.parentElement.children].filter((c) => c.localName === at.localName) : [];
      steps.unshift(twins.length > 1 ? `${tag}:nth-of-type(${twins.indexOf(at) + 1})` : tag);
      const path = steps.join(" > ");
      if (matchesOnce(path)) return path;
    }
    return steps.join(" > ");
  };
  const openingTag = (el) => {
    const attributes = [...el.attributes]
      .filter((a) => a.name !== "value" && a.name !== "nonce" && a.name !== "style")
      .map((a) => ` ${a.name}="${line(a.value, 120)}"`);
    return line(`<${el.localName}${attributes.join("")}>`, 500);
  };
  const react = (el) => {
    const key = Object.keys(el).find((k) => k.startsWith("__reactFiber$"));
    let component = null;
    let source = null;
    for (let fiber = key ? el[key] : null, hops = 0; fiber && hops < 50 && !component; fiber = fiber.return, hops++) {
      const from = fiber._debugSource;
      if (!source && from?.fileName) source = `${from.fileName}:${from.lineNumber}`;
      if (typeof fiber.type === "function") component = fiber.type.displayName || fiber.type.name || null;
    }
    return { component: component ? line(component, 120) : null, source: source ? line(source, 300) : null };
  };

  const dx = fullPage ? window.scrollX : 0;
  const dy = fullPage ? window.scrollY : 0;
  const elements = [];
  let truncated = false;
  for (const el of document.body?.querySelectorAll("*") ?? []) {
    if (el.ownerSVGElement || ["script", "style", "template", "noscript", "br"].includes(el.localName)) continue;
    const box = el.getBoundingClientRect();
    if (box.width < 4 || box.height < 4) continue;
    if (!fullPage && (box.right <= 0 || box.bottom <= 0 || box.left >= window.innerWidth || box.top >= window.innerHeight)) continue;
    const style = getComputedStyle(el);
    if (style.visibility === "hidden" || style.opacity === "0") continue;
    if (elements.length >= max) {
      truncated = true;
      break;
    }
    const text = line(el.innerText, 200);
    elements.push({
      selector: selectorOf(el),
      tag: el.localName,
      label: line(el.getAttribute("aria-label") || el.getAttribute("alt") || el.getAttribute("placeholder") || el.getAttribute("title") || text, 80),
      text,
      html: openingTag(el),
      ...react(el),
      x: Math.round(box.left + dx),
      y: Math.round(box.top + dy),
      width: Math.round(box.width),
      height: Math.round(box.height),
    });
  }
  return { elements, truncated };
}

async function elementsOf(page, png, fullPage) {
  let timer;
  const late = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error("timed out")), ELEMENTS_TIMEOUT_MS);
  });
  try {
    const found = await Promise.race([page.evaluate(collectElements, { max: MAX_ELEMENTS, fullPage }), late]);
    return { width: png.readUInt32BE(16), height: png.readUInt32BE(20), ...found };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function screenshot(rawUrl, flags) {
  const url = localUrl(rawUrl);
  if (!url) fail(2, `url_not_local: ${cut(rawUrl)} — only http:// on localhost, 127.0.0.1, 0.0.0.0 or [::1] is allowed`);
  const name = (flags.name ?? "page").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "").slice(0, 60) || "page";
  let viewport = { width: 1280, height: 800 };
  if (flags.viewport) {
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(flags.viewport);
    if (!m) fail(64, "--viewport must look like 1280x800");
    viewport = { width: Math.min(Number(m[1]), 4000), height: Math.min(Number(m[2]), 4000) };
  }

  mkdirSync(out, { recursive: true });
  const seq = readdirSync(out).filter((f) => f.endsWith(".png")).length + 1;
  const file = `${String(seq).padStart(3, "0")}-${name}.png`;
  const path = join(out, file);

  const launcher = await chromium();
  let browser;
  try {
    browser = await launcher.launch();
  } catch (error) {
    fail(3, `browser_unavailable: Chromium did not start (${cut(error?.message)})`);
  }
  const consoleErrors = [];
  let status = null;
  let title = "";
  try {
    const page = await browser.newPage({ viewport });
    page.on("console", (msg) => {
      if (msg.type() === "error" && consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(cut(msg.text()));
    });
    page.on("pageerror", (error) => {
      if (consoleErrors.length < MAX_CONSOLE_ERRORS) consoleErrors.push(cut(`Uncaught ${error?.message ?? error}`));
    });
    await page.route("**/*", (route) => {
      const target = route.request().url();
      if (/^(data|blob|about):/.test(target) || localUrl(target)) return route.continue();
      return route.abort("blockedbyclient");
    });
    try {
      const response = await page.goto(url.href, { waitUntil: "load", timeout: 30_000 });
      status = response ? response.status() : null;
    } catch (error) {
      fail(3, `could not load ${url.href}: ${cut(error?.message)}`);
    }
    if (flags["wait-for"]) {
      try {
        await page.waitForSelector(flags["wait-for"], { timeout: 15_000 });
      } catch {
        consoleErrors.push(cut(`windkeel-browse: ${flags["wait-for"]} did not appear within 15s`));
      }
    }
    title = cut(await page.title().catch(() => ""));
    const fullPage = flags.fullPage === true;
    const png = await page.screenshot({ path, fullPage });
    const elements = await elementsOf(page, png, fullPage);
    if (elements) writeFileSync(path.replace(/\.png$/, ".elements.json"), JSON.stringify(elements));
  } finally {
    await browser.close().catch(() => {});
  }

  const entry = { file, name, url: url.href, title, status, consoleErrors, at: new Date().toISOString() };
  appendFileSync(join(out, "index.jsonl"), `${JSON.stringify(entry)}\n`);
  const lines = [
    `screenshot: ${path}`,
    `url: ${url.href}`,
    `status: ${status ?? "none"}`,
    `title: ${title}`,
    `console errors: ${consoleErrors.length}`,
    ...consoleErrors.map((e) => `  - ${e}`),
    "(For your own check only: a maker screenshot is not verification evidence.)",
  ];
  process.stdout.write(`${lines.join("\n")}\n`);
}

function portOpen(port) {
  return new Promise((done) => {
    const socket = connect({ host: "127.0.0.1", port }, () => {
      socket.destroy();
      done(true);
    });
    socket.on("error", () => done(false));
  });
}

async function serve(flags) {
  const command = flags["--"];
  if (!command?.length) fail(64, "serve needs a command after --");
  const port = flags.port ? Number(flags.port) : 3000;
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail(64, "--port must be 1-65535");
  const timeout = (flags.timeout ? Number(flags.timeout) : 90) * 1000;
  mkdirSync(out, { recursive: true });
  const child = spawn(command[0], command.slice(1), { detached: true, stdio: "ignore" });
  child.unref();
  const until = Date.now() + timeout;
  while (Date.now() < until) {
    if (await portOpen(port)) {
      process.stdout.write(`serving: pid ${child.pid} on http://127.0.0.1:${port}\n`);
      return;
    }
    if (child.exitCode !== null) fail(1, `${command[0]} exited ${child.exitCode} before port ${port} opened`);
    await new Promise((r) => setTimeout(r, 500));
  }
  fail(1, `nothing listened on port ${port} within ${timeout / 1000}s (pid ${child.pid} left running)`);
}

async function check() {
  const launcher = await chromium();
  try {
    const browser = await launcher.launch();
    await browser.close();
  } catch (error) {
    fail(3, `browser_unavailable: Chromium did not start (${cut(error?.message)})`);
  }
  process.stdout.write("browser: ok\n");
}

const [command, ...rest] = process.argv.slice(2);
const { positional, flags } = parseArgs(rest);
if (command === "screenshot" && positional.length === 1) await screenshot(positional[0], flags);
else if (command === "serve") await serve(flags);
else if (command === "check") await check();
else {
  fail(
    64,
    "usage: windkeel-browse screenshot <url> [--name n] [--full-page] [--wait-for selector] [--viewport WxH]\n" +
      "       windkeel-browse serve [--port p] [--timeout s] -- <command...>\n" +
      "       windkeel-browse check",
  );
}
