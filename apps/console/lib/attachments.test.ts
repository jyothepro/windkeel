import assert from "node:assert/strict";
import { test } from "node:test";
import { MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, attachmentIdsFromForm, pickFiles, sizeLabel } from "./attachments.ts";

const file = (name: string, size: number) => ({ name, size });

test("files that are empty or too large are refused by name; the rest are kept", () => {
  const { accepted, problem } = pickFiles([file("a.png", 10), file("b.png", 0), file("c.mov", MAX_ATTACHMENT_BYTES + 1)], 0);
  assert.deepEqual(accepted.map((f) => f.name), ["a.png"]);
  assert.match(problem ?? "", /b\.png is empty/);
  assert.match(problem ?? "", /c\.mov is over 4\.0 MB/);
});

test("a task never takes more than its limit, counting what is already attached", () => {
  const { accepted, problem } = pickFiles([file("a", 1), file("b", 1)], MAX_ATTACHMENTS - 1);
  assert.deepEqual(accepted.map((f) => f.name), ["a"]);
  assert.match(problem ?? "", /up to 10 files/);
  assert.equal(pickFiles([file("a", 1)], 0).problem, null);
});

test("only attachment ids are read from the form", () => {
  const form = new FormData();
  form.append("attachment", "11111111-1111-1111-1111-111111111111");
  form.append("attachment", "../etc");
  assert.deepEqual(attachmentIdsFromForm(form), ["11111111-1111-1111-1111-111111111111"]);
});

test("sizes read the way people say them", () => {
  assert.deepEqual([sizeLabel(12), sizeLabel(2048), sizeLabel(1.5 * 1024 * 1024)], ["12 B", "2 KB", "1.5 MB"]);
});
