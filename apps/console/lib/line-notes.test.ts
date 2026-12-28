import { test } from "node:test";
import assert from "node:assert/strict";
import { lineNotesOpen, notesForFix, readStoredNotes } from "./line-notes.ts";

const notes = [
  { id: "1", path: "src/a.ts", line: 12, body: "Use the helper\nhere" },
  { id: "2", path: "src/b.ts", line: null, body: "  " },
  { id: "3", path: "README.md", line: null, body: "Mention the flag." },
];

test("notes open only on a run waiting for review with a pull request", () => {
  assert.equal(lineNotesOpen("WAITING_FOR_HUMAN", true), true);
  assert.equal(lineNotesOpen("WAITING_FOR_HUMAN", false), false);
  assert.equal(lineNotesOpen("IMPLEMENTING", true), false);
  assert.equal(lineNotesOpen("COMPLETED", true), false);
});

test("a fix carries the notes with their place", () => {
  assert.deepEqual(notesForFix(notes), [
    { path: "src/a.ts", line: 12, body: "Use the helper\nhere" },
    { path: "README.md", line: null, body: "Mention the flag." },
  ]);
});

test("stored notes that are not notes are dropped", () => {
  assert.deepEqual(readStoredNotes("not json"), []);
  assert.deepEqual(readStoredNotes(JSON.stringify([{ id: "1", path: "a", line: 2, body: "x" }, { id: 2 }])), [{ id: "1", path: "a", line: 2, body: "x" }]);
});
