import { test } from "node:test";
import assert from "node:assert/strict";
import { localCheckout } from "./checkout.ts";

test("a run with a pull request gets the CLI command and the plain git steps", () => {
  const checkout = localCheckout("run-1", "acme/widgets", 42);
  assert.deepEqual(checkout, {
    cli: "windkeel checkout run-1",
    git: ["git fetch origin +pull/42/head:windkeel/pr-42", "git worktree add ../widgets-pr-42 windkeel/pr-42"],
  });
});

test("a run with no pull request has nothing to check out", () => {
  assert.equal(localCheckout("run-1", "acme/widgets", null), null);
  assert.equal(localCheckout("run-1", null, 42), null);
});
