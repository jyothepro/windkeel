import assert from "node:assert/strict";
import { test } from "node:test";
import { checkoutCommand, checkoutPlan, originMatches, shellLine } from "../packages/cli/dist/commands/checkout.js";

const RUN = "aaaaaaaa-0000-0000-0000-000000000001";
const VERIFIED = "c".repeat(40);

function stubApi({ prNumber = 42, prMergedAt = null } = {}) {
  return {
    async getRun() {
      return { report: { task: { id: "task-1" }, verifications: [{ candidateSha: VERIFIED, verdictOfRecord: true }] } };
    },
    async listRuns() {
      return { items: [{ id: RUN, repositoryId: "repo-1", prNumber, prMergedAt, status: "WAITING_FOR_HUMAN" }] };
    },
    async listRepositories() {
      return { items: [{ id: "repo-1", fullName: "acme/widgets" }], hasNextPage: false, endCursor: null };
    },
  };
}

function collect() {
  const lines = [];
  return { lines, io: { out: (l) => lines.push(l), err: (l) => lines.push(`ERR ${l}`) } };
}

function fakeGit({ origin = "git@github.com:acme/widgets.git", head = VERIFIED, failOn = null } = {}) {
  const calls = [];
  return {
    calls,
    run(args) {
      calls.push(args.join(" "));
      if (failOn && args[0] === failOn) return { status: 1, stdout: "", stderr: "boom" };
      if (args[0] === "remote") return { status: 0, stdout: `${origin}\n`, stderr: "" };
      if (args[0] === "rev-parse") return { status: 0, stdout: `${head}\n`, stderr: "" };
      return { status: 0, stdout: "", stderr: "" };
    },
  };
}

test("the plan fetches the pull request head into its own branch and adds a worktree beside the clone", () => {
  const plan = checkoutPlan({ runId: RUN, fullName: "acme/widgets", prNumber: 42, verifiedSha: null }, "/src/widgets");
  assert.equal(plan.branch, "windkeel/pr-42");
  assert.equal(plan.dir, "/src/widgets-pr-42");
  assert.deepEqual(plan.commands.map(shellLine), [
    "git fetch origin +pull/42/head:windkeel/pr-42",
    "git worktree add /src/widgets-pr-42 windkeel/pr-42",
  ]);
});

test("origin matching accepts https and ssh remotes of the same repository only", () => {
  assert.equal(originMatches("https://github.com/acme/widgets.git", "acme/widgets"), true);
  assert.equal(originMatches("git@github.com:Acme/Widgets.git", "acme/widgets"), true);
  assert.equal(originMatches("https://github.com/acme/widgets-fork", "acme/widgets"), false);
});

test("checkout runs the plan and says the head is the verified commit", async () => {
  const { lines, io } = collect();
  const git = fakeGit();
  const code = await checkoutCommand(stubApi(), io, RUN, { cwd: "/src/widgets", git });
  assert.equal(code, 0);
  assert.ok(git.calls.includes("fetch origin +pull/42/head:windkeel/pr-42"));
  assert.ok(git.calls.includes("worktree add /src/widgets-pr-42 windkeel/pr-42"));
  assert.ok(lines.some((l) => l.includes("verified commit cccccccccccc")));
});

test("checkout warns when someone pushed after verification", async () => {
  const { lines, io } = collect();
  const code = await checkoutCommand(stubApi(), io, RUN, { cwd: "/src/widgets", git: fakeGit({ head: "d".repeat(40) }) });
  assert.equal(code, 0);
  assert.ok(lines.some((l) => l.includes("not the commit Windkeel verified")));
});

test("checkout refuses a clone of another repository, and touches nothing", async () => {
  const { lines, io } = collect();
  const git = fakeGit({ origin: "https://github.com/other/thing.git" });
  const code = await checkoutCommand(stubApi(), io, RUN, { cwd: "/src/thing", git });
  assert.equal(code, 1);
  assert.deepEqual(git.calls, ["remote get-url origin"]);
  assert.ok(lines.some((l) => l.startsWith("ERR") && l.includes("acme/widgets")));
});

test("a run with no pull request exits 1 and says why", async () => {
  const { lines, io } = collect();
  const code = await checkoutCommand(stubApi({ prNumber: null }), io, RUN, { cwd: "/src/widgets", git: fakeGit() });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => l.includes("no pull request yet")));
});

test("--print runs nothing and prints the commands", async () => {
  const { lines, io } = collect();
  const git = fakeGit();
  const code = await checkoutCommand(stubApi(), io, RUN, { cwd: "/src/widgets", git, print: true });
  assert.equal(code, 0);
  assert.deepEqual(git.calls, []);
  assert.ok(lines.includes("git fetch origin +pull/42/head:windkeel/pr-42"));
});

test("a failing git step stops and reports it", async () => {
  const { lines, io } = collect();
  const code = await checkoutCommand(stubApi(), io, RUN, { cwd: "/src/widgets", git: fakeGit({ failOn: "worktree" }) });
  assert.equal(code, 1);
  assert.ok(lines.some((l) => l.startsWith("ERR") && l.includes("boom")));
});
