import { test } from "node:test";
import assert from "node:assert/strict";
import { appendTranscript, finalTranscript } from "./dictation.ts";

test("dictated text is appended with one space, and silence changes nothing", () => {
  assert.equal(appendTranscript("", "  use the  helper "), "use the helper");
  assert.equal(appendTranscript("Fix it.", "then test"), "Fix it. then test");
  assert.equal(appendTranscript("Fix it.\n", "then test"), "Fix it.\nthen test");
  assert.equal(appendTranscript("keep", "   "), "keep");
});

test("only final results from the new index on are taken", () => {
  const results = [
    { isFinal: true, 0: { transcript: "old" } },
    { isFinal: true, 0: { transcript: "rename the" } },
    { isFinal: true, 0: { transcript: "constant" } },
    { isFinal: false, 0: { transcript: "and" } },
  ];
  assert.equal(finalTranscript(results, 1), "rename the constant");
});
