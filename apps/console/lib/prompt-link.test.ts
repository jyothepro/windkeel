import { test } from "node:test";
import assert from "node:assert/strict";
import { buildPromptLink, hasPrefill, readPromptLink, PROMPT_LINK_MAX } from "./prompt-link.ts";

const REPOS = [
  { id: "11111111-1111-1111-1111-111111111111", fullName: "acme/widgets" },
  { id: "22222222-2222-2222-2222-222222222222", fullName: "acme/gadgets" },
];

test("a prompt link prefills every field it names, matching a repository by id or by name", () => {
  const byName = readPromptLink({ repository: "ACME/Gadgets", change: "Fix the cart", title: "Cart", link: "https://github.com/acme/gadgets/issues/3", risk: "sensitive", playbook: "dependency-bump" }, REPOS, ["dependency-bump"]);
  assert.deepEqual(byName, {
    change: "Fix the cart",
    title: "Cart",
    link: "https://github.com/acme/gadgets/issues/3",
    repositoryId: REPOS[1]!.id,
    riskLevel: "high",
    playbook: "dependency-bump",
    notes: [],
  });
  assert.equal(readPromptLink({ repo: REPOS[0]!.id }, REPOS).repositoryId, REPOS[0]!.id);
  assert.equal(readPromptLink({ description: "from description" }, REPOS).change, "from description");
  assert.equal(readPromptLink({ change: ["first", "second"] }, REPOS).change, "first");
});

test("what a link asks for that this organization doesn't have is dropped, and said so", () => {
  const p = readPromptLink({ repository: "evil/elsewhere", risk: "yolo", playbook: "nope" }, REPOS, ["dependency-bump"]);
  assert.equal(p.repositoryId, null);
  assert.equal(p.riskLevel, "medium");
  assert.equal(p.playbook, "");
  assert.equal(p.notes.length, 3);
  assert.match(p.notes[0]!, /evil\/elsewhere/);
});

test("over-long fields are cut to their limits", () => {
  const p = readPromptLink({ change: "x".repeat(PROMPT_LINK_MAX.change + 50) }, REPOS);
  assert.equal(p.change.length, PROMPT_LINK_MAX.change);
  assert.match(p.notes[0]!, /was cut/);
});

test("a built link reads back as the same prefill", () => {
  const url = buildPromptLink("https://console.example", { repository: "acme/widgets", title: "Cart", change: "Fix the cart\n\nDone when: tests pass & it renders", riskLevel: "low", playbook: "" });
  assert.equal(new URL(url).pathname, "/tasks/new");
  assert.equal(new URL(url).searchParams.has("playbook"), false, "empty fields stay out of the link");
  const params = Object.fromEntries(new URL(url).searchParams);
  const p = readPromptLink(params, REPOS);
  assert.equal(p.change, "Fix the cart\n\nDone when: tests pass & it renders");
  assert.equal(p.repositoryId, REPOS[0]!.id);
  assert.equal(p.riskLevel, "low");
  assert.equal(hasPrefill(p), true);
  assert.equal(hasPrefill(readPromptLink({}, REPOS)), false);
  assert.equal(new URL(buildPromptLink("https://c.example", { riskLevel: "medium" })).search, "", "the default level is not written");
});
