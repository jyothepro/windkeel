/**
 * A task that owns paths is held to them by the verifier (ADR-0046).
 *
 * The list comes from the factory's database, the check reads git and not the maker's word, and
 * everything it cannot establish blocks. Without a list the engine's package is what it always was.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { buildMakerPrompt } from "../dist/factory/workflow/handlers/implementing-prompt.js";
import { createVerificationEngine } from "../packages/verification/dist/engine/engine.js";
import { LocalExecutionEnvironment } from "../packages/verification/dist/exec/local.js";
import { normalizeOwnedPath, overlapBetween, ownedPathsOverlap, pathsOutside } from "../packages/verification/dist/owned-paths.js";
import { runOwnedPaths } from "../packages/verification/dist/stages/owned-paths.js";
import { fixtureRepo, readJson, tempDir } from "./helpers.js";

test("a path is relative, inside the repository, and never a wildcard", () => {
  for (const [raw, expected] of [
    ["src/a.ts", "src/a.ts"],
    ["./src/a/", "src/a/"],
    ["src/a/**", "src/a/"],
    ["app/(console)/runs/[id]/page.tsx", "app/(console)/runs/[id]/page.tsx"],
    [".github/workflows/ci.yml", ".github/workflows/ci.yml"],
  ]) {
    assert.equal(normalizeOwnedPath(raw), expected, raw);
  }
  for (const bad of ["", " ", ".", "./", "/", "/etc/passwd", "../x", "a/../b", "a//b", "src/*.ts", "src/?", "**", ".git/config", ".GIT/hooks/", "a\nb", "a\\b", "a`b"]) {
    assert.equal(normalizeOwnedPath(bad), null, JSON.stringify(bad));
  }
});

test("a directory owns what is under it, a file only itself", () => {
  assert.deepEqual(pathsOutside(["src/a/", "b.ts"], ["src/a/x.ts", "src/ab.ts", "b.ts", "b.ts.bak", "src/a"]), ["src/ab.ts", "b.ts.bak", "src/a"]);
  assert.deepEqual(pathsOutside([], ["x"]), ["x"], "owning nothing puts everything outside");
  assert.equal(ownedPathsOverlap("src/", "src/a/b.ts"), true);
  assert.equal(ownedPathsOverlap("src/a", "src/a/"), true);
  assert.equal(ownedPathsOverlap("src/a/", "src/ab/"), false);
  assert.deepEqual(overlapBetween([["a/"], ["b/"], ["c", "a/x"]]), { left: 0, right: 2, path: "a/" });
  assert.equal(overlapBetween([["a/", "a/x"], ["b/"]]), null, "one owner may repeat itself");
});

const git = (repo, ...args) => {
  const r = spawnSync("git", args, { cwd: repo, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.trim();
};

/** A repository whose head changes `write` and removes or moves what `edit` says. */
function changed(write, edit = () => {}) {
  const repo = fixtureRepo({ test: "true" });
  const put = (files) => {
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(repo, path)), { recursive: true });
      writeFileSync(join(repo, path), text);
    }
  };
  put({ "src/a/one.js": "const one = 1;\nconst more = 1;\n", "src/b/two.js": "2\n" });
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "base");
  const base = git(repo, "rev-parse", "HEAD");
  put(write);
  edit(repo);
  git(repo, "add", "-A");
  git(repo, "commit", "-qm", "head");
  return { repo, base, head: git(repo, "rev-parse", "HEAD") };
}

async function verify({ repo, base, head }, ownedPaths) {
  const out = join(tempDir("out"), "evidence");
  const result = await createVerificationEngine().verify({
    execEnv: new LocalExecutionEnvironment(),
    repo,
    out,
    subject: { repo: "fixture", pr: null, title: "t", head_sha: head, base_sha: base, author: { login: "maker", kind: "agent" } },
    runner: "test",
    prBody: "",
    issueBody: "",
    criteria: [{ id: "AC1", text: "it works", source: { kind: "explicit", ref: "t" } }],
    models: { endpoints: [] },
    signer: { sign: async () => ({ signed: false, reason: "test" }) },
    ...(ownedPaths ? { ownedPaths } : {}),
  });
  const evidence = readdirSync(join(out, "evidence"))
    .filter((f) => f.endsWith(".json"))
    .map((f) => readJson(out, `evidence/${f}`));
  return { result, evidence, item: evidence.find((e) => e.type === "owned_paths_result"), manifest: readJson(out, "manifest.json") };
}

test("a change inside its paths passes the check, and the package says what was owned", async () => {
  const { result, item, manifest } = await verify(changed({ "src/a/one.js": "1;\n", "src/a/new dir/é.js": "3\n" }), ["src/a/"]);
  assert.equal(item.status, "passed");
  assert.match(item.summary, /all 2 changed file/);
  assert.deepEqual(manifest.owned_paths, ["src/a/"]);
  assert.ok(!result.computation.blocking.some((id) => id.startsWith("F-owned-paths")));
});

test("a file outside fails the verdict, and the repair packet says to put it back", async () => {
  const { result, item } = await verify(changed({ "src/a/one.js": "1;\n", "package-lock.json": "{}\n" }), ["src/a/"]);
  assert.equal(result.verdict, "fail");
  assert.equal(item.status, "failed");
  assert.deepEqual(item.findings.map((f) => f.location), ["package-lock.json"]);
  assert.ok(result.computation.blocking.includes("F-owned-paths-1"));
  assert.deepEqual(result.repair.failed_checks.map((c) => c.check), ["owned_paths"]);
  assert.match(result.repair.recommended_focus[0], /put these files back exactly.*package-lock\.json/);
  assert.ok(!result.repair.recommended_focus.some((f) => /exit 0/.test(f)));
});

test("a deletion outside, and a move out of the owned directory, both count", async () => {
  const deleted = await verify(changed({}, (repo) => git(repo, "rm", "-q", "src/b/two.js")), ["src/a/"]);
  assert.deepEqual(deleted.item.findings.map((f) => f.location), ["src/b/two.js"]);
  const moved = await verify(changed({}, (repo) => git(repo, "mv", "src/b/two.js", "src/a/two.js")), ["src/a/"]);
  assert.deepEqual(moved.item.findings.map((f) => f.location), ["src/b/two.js"], "a rename must not hide where it came from");
});

test("a submodule the candidate asks git to ignore is still seen", async () => {
  const sha = "a".repeat(40);
  const change = changed({ ".gitmodules": '[submodule "x"]\n\tpath = x\n\turl = ./x\n\tignore = all\n' });
  git(change.repo, "update-index", "--add", "--cacheinfo", `160000,${sha},x`);
  git(change.repo, "commit", "-qm", "submodule");
  const run = await runOwnedPaths(new LocalExecutionEnvironment(), "ev-01", "test", {
    repo: change.repo,
    baseSha: change.base,
    headSha: git(change.repo, "rev-parse", "HEAD"),
    ownedPaths: [".gitmodules"],
  });
  assert.deepEqual(run.evidence.findings.map((f) => f.location), ["x"]);
});

test("when git cannot list the files the check blocks, and nobody is asked to repair code for it", async () => {
  const { repo, head } = changed({ "src/a/one.js": "1;\n" });
  const run = await runOwnedPaths(new LocalExecutionEnvironment(), "ev-01", "test", { repo, baseSha: "0".repeat(40), headSha: head, ownedPaths: ["src/a/"] });
  assert.equal(run.evidence.status, "failed");
  assert.equal(run.evidence.findings[0].severity, "blocking");
  assert.match(run.evidence.reason, /^check_could_not_run/);
});

test("an empty list owns nothing; no list leaves the package as it was", async () => {
  const change = changed({ "src/a/one.js": "1;\n" });
  const empty = await verify(change, []);
  assert.equal(empty.item.status, "failed");
  const none = await verify(change);
  assert.equal(none.item, undefined);
  assert.ok(!("owned_paths" in none.manifest));
});

test("the maker is told its paths, and only when it has some", () => {
  const task = { title: "T", description: "D", acceptanceCriteria: [] };
  const prompt = buildMakerPrompt({ ...task, ownedPaths: ["src/a/", "README.md"] });
  assert.match(prompt, /## Paths you own/);
  assert.match(prompt, /- `src\/a\/` and everything under it\n- `README\.md`\n/);
  assert.equal(buildMakerPrompt({ ...task, ownedPaths: null }), buildMakerPrompt(task));
});
