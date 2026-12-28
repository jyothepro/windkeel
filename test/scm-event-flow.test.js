/**
 * The GitLab issue event through the real Workflow runtime (ADR-0051 §7): `startScmIssueEvent`,
 * what the webhook calls, starts the flow by id and its one step runs with the step host's own
 * dependencies. The connection does not exist, so no host is contacted.
 */
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { after, test } from "node:test";
import { startScmIssueEvent } from "../dist/factory/workflow/vercel.js";
import { closeWorkflowRuntime, runtimeSkip, workflowRuntime } from "./workflow-runtime.js";
import { createMigratedDatabase, dropMigratedDatabase } from "./migrated-db.js";

const skip = runtimeSkip(process.env.TEST_DATABASE_URL);

after(async () => {
  await closeWorkflowRuntime();
});

test("an issue event runs on the step host and finishes", { skip }, async () => {
  const schema = `windkeel_scmflow_${Date.now()}_${process.pid}`;
  const url = await createMigratedDatabase(schema);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
  const env = {
    DATABASE_URL: `${url}${url.includes("?") ? "&" : "?"}options=${encodeURIComponent(`-c search_path=${schema}`)}`,
    DATABASE_POOL_URL: undefined,
    WINDKEEL_REPOSITORY_URL: "https://github.com/o/r",
    OPENAI_API_KEY: "sk-not-a-real-key",
    GITHUB_APP_ID: "1",
    GITHUB_APP_PRIVATE_KEY: privateKey,
  };
  const saved = {};
  for (const [name, value] of Object.entries(env)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    const { world } = await workflowRuntime();
    const { executionId } = await startScmIssueEvent(
      { connectionId: "11111111-1111-1111-1111-111111111111", deliveryKey: "d", issueNumber: 7, actor: "dana", action: "labelled" },
      { world },
    );
    let run = await world.runs.get(executionId, { resolveData: "none" });
    for (let i = 0; i < 300 && !["completed", "failed", "cancelled"].includes(run.status); i++) {
      await new Promise((done) => setTimeout(done, 100));
      run = await world.runs.get(executionId, { resolveData: "none" });
    }
    const detail = await world.runs.get(executionId);
    assert.equal(run.status, "completed", JSON.stringify(detail.error ?? {}));
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await dropMigratedDatabase(schema);
  }
});
