#!/usr/bin/env node

import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const out = resolve(process.env.WINDKEEL_BROWSER_OUT || join(process.cwd(), ".windkeel", "browser"));
const stateDir = resolve(process.env.WINDKEEL_DESKTOP_STATE || join(tmpdir(), "windkeel-desktop"));
const stateFile = join(stateDir, "desktop.json");
const DEFAULT_SCREEN = process.env.WINDKEEL_DESKTOP_SCREEN || "1280x800";
const MAX_TEXT = 500;
const MAX_TYPED = 5000;
const TYPED_AT_ONCE = 200;
const KEY_MS = 5;
const BORROWED_KEY_MS = 100;
const MAX_SCROLL = 50;
const SETTLE_MS = 300;
const BUTTONS = { left: "1", middle: "2", right: "3" };
const WHEEL = { up: "4", down: "5", left: "6", right: "7" };
const FLAGS_WITH_VALUE = new Set(["name", "window", "button", "at", "timeout", "screen"]);
const SWITCHES = new Set(["double", "look"]);

const USAGE = [
  "usage: windkeel-desktop run [--timeout s] -- <command...>   start an app and wait for its window",
  "       windkeel-desktop windows                            list open windows with id, position and title",
  "       windkeel-desktop focus <window id>",
  "       windkeel-desktop screenshot [--name n] [--window id]",
  "       windkeel-desktop click <x> <y> [--button left|middle|right] [--double]",
  "       windkeel-desktop move <x> <y>",
  "       windkeel-desktop drag <x1> <y1> <x2> <y2>",
  "       windkeel-desktop scroll <up|down|left|right> [steps] [--at x,y]",
  "       windkeel-desktop type <text>",
  "       windkeel-desktop key <combination, e.g. ctrl+s or Return>",
  "       windkeel-desktop start [--screen WxH] | stop | check",
  "       add --look to any action to take a screenshot after it",
].join("\n");

function fail(code, message) {
  process.stderr.write(`windkeel-desktop: ${message}\n`);
  process.exit(code);
}

const say = (line) => process.stdout.write(`${line}\n`);
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

function cut(text) {
  const s = String(text ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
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
    const name = arg.startsWith("--") ? arg.slice(2) : null;
    if (name === null) positional.push(arg);
    else if (SWITCHES.has(name)) flags[name] = true;
    else if (FLAGS_WITH_VALUE.has(name)) {
      const value = argv[++i];
      if (value === undefined) fail(64, `${arg} needs a value`);
      flags[name] = value;
    } else fail(64, `unknown option ${arg}`);
  }
  return { positional, flags };
}

function parseScreen(raw) {
  const m = /^(\d{3,4})x(\d{3,4})$/.exec(raw);
  if (!m || Number(m[1]) < 320 || Number(m[2]) < 240 || Number(m[1]) > 3840 || Number(m[2]) > 2160) {
    fail(64, "the screen must look like 1280x800, from 320x240 to 3840x2160");
  }
  return { width: Number(m[1]), height: Number(m[2]) };
}

function alive(pid) {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    return !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${pid}/stat`, "utf8"));
  } catch {
    return true;
  }
}

function current() {
  try {
    const state = JSON.parse(readFileSync(stateFile, "utf8"));
    return alive(state.pid) && alive(state.wmPid) ? state : null;
  } catch {
    return null;
  }
}

function running() {
  return current() ?? fail(1, "the desktop is not running; start your app with `windkeel-desktop run -- <command...>`");
}

function desktopEnv(display) {
  const env = {
    ...process.env,
    DISPLAY: display,
    GDK_BACKEND: "x11",
    QT_QPA_PLATFORM: "xcb",
    SDL_VIDEODRIVER: "x11",
    ELECTRON_OZONE_PLATFORM_HINT: "x11",
    LIBGL_ALWAYS_SOFTWARE: "1",
  };
  delete env.WAYLAND_DISPLAY;
  if (!env.LC_ALL && !env.LC_CTYPE && !env.LANG) env.LANG = "C.UTF-8";
  return env;
}

function tool(state, command, args) {
  const result = spawnSync(command, args, { encoding: "utf8", env: { ...desktopEnv(state.display), LC_ALL: "C.UTF-8" }, timeout: 30_000 });
  if (result.error) fail(3, `${command} did not run: ${cut(result.error.message)}`);
  return result;
}

function must(state, command, args) {
  const result = tool(state, command, args);
  if (result.status !== 0) fail(1, `${command} failed: ${cut(result.stderr || result.stdout) || `exit ${result.status}`}`);
  return result.stdout;
}

function launch(command, args, { env, log, displayPipe }) {
  const fd = openSync(join(stateDir, log), "a");
  const child = spawn(command, args, {
    detached: true,
    env,
    stdio: ["ignore", fd, fd, ...(displayPipe ? ["pipe"] : [])],
  });
  closeSync(fd);
  child.launchError = null;
  child.on("error", (error) => (child.launchError = error));
  return child;
}

const lastWords = (log) => {
  try {
    return cut(readFileSync(join(stateDir, log), "utf8").trim().slice(-MAX_TEXT));
  } catch {
    return "";
  }
};

async function start(rawScreen) {
  const already = current();
  if (already) {
    if (rawScreen && rawScreen !== already.screen) fail(1, `the desktop is already running at ${already.screen}; run stop first`);
    return already;
  }
  const raw = rawScreen ?? DEFAULT_SCREEN;
  const { width, height } = parseScreen(raw);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  rmSync(stateFile, { force: true });

  const server = launch(
    "Xvfb",
    ["-displayfd", "3", "-screen", "0", `${width}x${height}x24`, "-nolisten", "tcp", "-noreset"],
    { env: process.env, log: "xvfb.log", displayPipe: true },
  );
  const number = await new Promise((done) => {
    let text = "";
    const timer = setTimeout(() => done(null), 15_000);
    const finish = (value) => {
      clearTimeout(timer);
      done(value);
    };
    server.stdio[3].on("data", (chunk) => {
      text += chunk;
      if (text.includes("\n")) finish(text.trim());
    });
    server.stdio[3].on("error", () => finish(null));
    server.on("error", () => finish(null));
    server.on("exit", () => finish(null));
  });
  if (number === null || !/^\d+$/.test(number)) {
    if (server.pid) stopTree(server.pid);
    fail(3, `desktop_unavailable: the virtual screen did not start (${cut(server.launchError?.message) || lastWords("xvfb.log") || "no reason given"})`);
  }
  server.stdio[3].destroy();
  server.unref();

  const display = `:${number}`;
  const wm = launch("openbox", ["--sm-disable"], { env: desktopEnv(display), log: "openbox.log" });
  wm.unref();
  const until = Date.now() + 10_000;
  const state = { display, screen: raw, width, height, pid: server.pid, wmPid: wm.pid };
  while (wm.launchError === null && wm.exitCode === null && Date.now() < until) {
    if (tool(state, "wmctrl", ["-m"]).status === 0) {
      writeFileSync(stateFile, JSON.stringify(state));
      return state;
    }
    await sleep(100);
  }
  if (wm.pid) stopTree(wm.pid);
  stopTree(server.pid);
  fail(3, `desktop_unavailable: the window manager did not start (${cut(wm.launchError?.message) || lastWords("openbox.log") || "no reason given"})`);
}

function stopTree(pid) {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, "SIGTERM");
      return;
    } catch {
      continue;
    }
  }
}

function windowsOf(state) {
  const listed = tool(state, "wmctrl", ["-l"]);
  if (listed.status !== 0) return [];
  return listed.stdout.split("\n").flatMap((line) => {
    const m = /^(0x[0-9a-f]+)\s+(-?\d+)\s+\S+ ?(.*)$/.exec(line);
    if (!m) return [];
    const geometry = tool(state, "xdotool", ["getwindowgeometry", "--shell", String(Number(m[1]))]);
    if (geometry.status !== 0) return [];
    const at = Object.fromEntries(geometry.stdout.split("\n").map((l) => l.split("=")));
    return [{ id: m[1], title: cut(m[3]), x: Number(at.X), y: Number(at.Y), width: Number(at.WIDTH), height: Number(at.HEIGHT) }];
  });
}

const describe = (w) => `${w.id}  ${w.width}x${w.height} at ${w.x},${w.y}  ${w.title || "(no title)"}`;

function windowId(raw) {
  if (!/^(0x[0-9a-fA-F]{1,8}|\d{1,10})$/.test(raw ?? "")) fail(64, "a window id looks like 0x1400003; run `windkeel-desktop windows` to list them");
  return String(Number(raw));
}

function point(state, rawX, rawY) {
  if (!/^\d{1,5}$/.test(rawX ?? "") || !/^\d{1,5}$/.test(rawY ?? "")) fail(64, "a position is two whole numbers of pixels from the top left, such as 640 400");
  if (Number(rawX) >= state.width || Number(rawY) >= state.height) fail(2, `${rawX},${rawY} is off the ${state.width}x${state.height} screen`);
  return [rawX, rawY];
}

function screenshot(state, flags) {
  const kept = flags.name !== undefined;
  const name = (flags.name ?? "look").replace(/[^A-Za-z0-9._-]/g, "-").replace(/^[.-]+/, "").slice(0, 60) || "screen";
  const dir = kept ? out : join(stateDir, "looks");
  mkdirSync(dir, { recursive: true });
  const last = readdirSync(dir).reduce((max, f) => Math.max(max, Number(/^(\d+)-.*\.png$/.exec(f)?.[1] ?? 0)), 0);
  const file = `${String(last + 1).padStart(3, "0")}-${name}.png`;
  const path = join(dir, file);
  const target = flags.window === undefined ? null : windowId(flags.window);
  if (target) must(state, "xdotool", ["windowactivate", "--sync", target]);
  must(state, "scrot", [...(target ? ["--window", target] : ["--pointer"]), path]);
  if (!existsSync(path)) fail(1, "no screenshot was written");
  const active = tool(state, "xdotool", ["getactivewindow", "getwindowname"]);
  const title = active.status === 0 ? cut(active.stdout) : "";
  if (kept) {
    const entry = { file, name, url: null, title, consoleErrors: [], at: new Date().toISOString() };
    appendFileSync(join(out, "index.jsonl"), `${JSON.stringify(entry)}\n`);
  }
  say(`screenshot: ${path}`);
  say(`active window: ${title || "none"}`);
  if (kept) say("(For your own check only: a maker screenshot is not verification evidence.)");
}

async function run(flags) {
  const command = flags["--"];
  if (!command?.length) fail(64, "run needs a command after --");
  const seconds = flags.timeout === undefined ? 60 : Number(flags.timeout);
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 600) fail(64, "--timeout must be 1 to 600 seconds");
  const state = await start(flags.screen);
  const before = new Set(windowsOf(state).map((w) => w.id));
  const count = readdirSync(stateDir).filter((f) => /^app-\d+\.log$/.test(f)).length + 1;
  const log = `app-${count}.log`;
  const child = launch(command[0], command.slice(1), { env: desktopEnv(state.display), log });
  child.unref();
  const until = Date.now() + seconds * 1000;
  while (Date.now() < until) {
    await sleep(250);
    if (child.launchError) fail(1, `could not start ${cut(command[0])}: ${cut(child.launchError.message)}`);
    const opened = windowsOf(state).filter((w) => !before.has(w.id));
    if (opened.length) {
      await sleep(SETTLE_MS);
      say(`running: pid ${child.pid} on display ${state.display}, output in ${join(stateDir, log)}`);
      for (const w of windowsOf(state).filter((w) => !before.has(w.id))) say(`window: ${describe(w)}`);
      if (flags.look) screenshot(state, {});
      return;
    }
    if (child.exitCode !== null && child.exitCode !== 0) {
      fail(1, `${cut(command[0])} exited ${child.exitCode} before it opened a window: ${lastWords(log)}`);
    }
    if (child.signalCode !== null) fail(1, `${cut(command[0])} was killed by ${child.signalCode} before it opened a window: ${lastWords(log)}`);
  }
  fail(1, `no window opened within ${seconds}s (pid ${child.pid}, output in ${join(stateDir, log)}): ${lastWords(log)}`);
}

function stop() {
  let state;
  try {
    state = JSON.parse(readFileSync(stateFile, "utf8"));
  } catch {
    say("desktop: not running");
    return;
  }
  if (alive(state.wmPid)) stopTree(state.wmPid);
  if (alive(state.pid)) stopTree(state.pid);
  rmSync(stateFile, { force: true });
  say("desktop: stopped");
}

const [command, ...rest] = process.argv.slice(2);
const typed = command === "type" && rest[0] === "--" ? rest.slice(1) : null;
const { positional, flags } = typed ? { positional: typed, flags: {} } : parseArgs(rest);

const ACTIONS = {
  async focus(state) {
    must(state, "xdotool", ["windowactivate", "--sync", windowId(positional[0])]);
    return "focused";
  },
  async click(state) {
    const button = BUTTONS[flags.button ?? "left"];
    if (!button) fail(64, "--button must be left, middle or right");
    const [x, y] = point(state, positional[0], positional[1]);
    must(state, "xdotool", ["mousemove", "--sync", x, y, "click", ...(flags.double ? ["--repeat", "2", "--delay", "80"] : []), button]);
    return `${flags.double ? "double-" : ""}clicked ${x},${y}`;
  },
  async move(state) {
    const [x, y] = point(state, positional[0], positional[1]);
    must(state, "xdotool", ["mousemove", "--sync", x, y]);
    return `pointer at ${x},${y}`;
  },
  async drag(state) {
    const [x1, y1] = point(state, positional[0], positional[1]);
    const [x2, y2] = point(state, positional[2], positional[3]);
    const midway = [Math.round((Number(x1) + Number(x2)) / 2), Math.round((Number(y1) + Number(y2)) / 2)].map(String);
    const step = ["sleep", "0.05"];
    must(state, "xdotool", ["mousemove", x1, y1, ...step, "mousedown", "1", ...step, "mousemove", ...midway, ...step, "mousemove", x2, y2, ...step, "mouseup", "1"]);
    return `dragged ${x1},${y1} to ${x2},${y2}`;
  },
  async scroll(state) {
    const wheel = WHEEL[positional[0]];
    if (!wheel) fail(64, "scroll needs up, down, left or right");
    const steps = positional[1] === undefined ? 3 : Number(positional[1]);
    if (!Number.isInteger(steps) || steps < 1 || steps > MAX_SCROLL) fail(64, `scroll steps must be 1 to ${MAX_SCROLL}`);
    const at = flags.at === undefined ? [] : ["mousemove", "--sync", ...point(state, ...flags.at.split(","))];
    must(state, "xdotool", [...at, "click", "--repeat", String(steps), "--delay", "30", wheel]);
    return `scrolled ${positional[0]} ${steps}`;
  },
  async type(state) {
    const text = positional.join(" ");
    if (!text) fail(64, "type needs some text");
    if (text.length > MAX_TYPED) fail(64, `type takes at most ${MAX_TYPED} characters at a time`);
    for (const [part] of text.matchAll(/[\0-\x7f]+|[^\0-\x7f]+/g)) {
      const delay = String(part.charCodeAt(0) > 0x7f ? BORROWED_KEY_MS : KEY_MS);
      const chars = Array.from(part);
      for (let i = 0; i < chars.length; i += TYPED_AT_ONCE) {
        must(state, "xdotool", ["type", "--delay", delay, "--", chars.slice(i, i + TYPED_AT_ONCE).join("")]);
      }
    }
    return `typed ${text.length} character(s)`;
  },
  async key(state) {
    if (!/^[A-Za-z0-9_]+(\+[A-Za-z0-9_]+)*$/.test(positional[0] ?? "")) fail(64, "key needs a combination such as ctrl+s, alt+F4 or Return");
    const pressed = tool(state, "xdotool", ["key", "--", positional[0]]);
    if (pressed.status !== 0 || /No such key name/i.test(pressed.stderr)) fail(2, `${positional[0]} is not a key: ${cut(pressed.stderr)}`);
    return `pressed ${positional[0]}`;
  },
};

if (command === "run") await run(flags);
else if (command === "start") {
  const state = await start(flags.screen);
  say(`desktop: ${state.screen} on display ${state.display}`);
} else if (command === "check") {
  const already = current();
  const state = await start();
  screenshot(state, {});
  if (!already) stop();
  say("desktop: ok");
} else if (command === "stop") stop();
else if (command === "screenshot") screenshot(running(), flags);
else if (command === "windows") {
  const open = windowsOf(running());
  say(open.length ? open.map(describe).join("\n") : "no windows are open");
} else if (command !== undefined && Object.hasOwn(ACTIONS, command)) {
  const state = running();
  say(await ACTIONS[command](state));
  if (flags.look) {
    await sleep(SETTLE_MS);
    screenshot(state, {});
  }
} else fail(64, USAGE);
process.exit(0);
