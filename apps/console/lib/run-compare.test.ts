import { test } from "node:test";
import assert from "node:assert/strict";
import { compareRuns, duration } from "./run-compare.ts";
import type { RunDetail } from "./types.ts";

function detail(id: string, over: {
  startedAt: string | null;
  completedAt?: string | null;
  verdict?: "pass" | "warn" | "fail" | null;
  cost?: number;
  repairs?: number;
  harness?: string;
  model?: string;
  checker?: string;
  state?: RunDetail["report"]["state"];
}): RunDetail {
  const terminal = over.state === undefined || over.state === "COMPLETED" || over.state === "FAILED";
  return {
    rendered: "",
    terminal,
    cursor: "0",
    modelConfig: over.model
      ? {
          version: 1,
          maker: { provider: "openai", vendor: "openai", model: over.model, keySource: "windkeel" },
          checker: over.checker ? [{ provider: "anthropic", vendor: "anthropic", model: over.checker, keySource: "windkeel" }] : [],
          resolvedAt: "2026-12-01T00:00:00Z",
          policyIds: [],
        }
      : null,
    report: {
      engineeringRunId: id,
      task: { id: "t", title: "T", riskLevel: "low", criteria: [], criteriaProvenance: "extracted", criteriaGeneratedBy: null, criteriaApprovedBy: null, criteriaApprovedAt: null },
      state: over.state ?? "COMPLETED",
      terminal,
      stopReason: null,
      stopReasonText: null,
      finalVerdict: over.verdict ?? null,
      startedAt: over.startedAt,
      completedAt: over.completedAt ?? null,
      verifications: [],
      repairAttempts: [],
      repairAttemptsTaken: over.repairs ?? 0,
      repairCap: 3,
      agentRuns: over.harness
        ? [{ id: `${id}-a`, role: "implementer", workerType: over.harness, model: over.model ?? "m", startedAt: null, completedAt: null, modelCostUsd: null, cachedInputShare: null }]
        : [],
      cost: { totalUsd: over.cost ?? 0, modelUsd: 0, sandboxUsd: 0, unpricedModelCalls: 0, runCostUsd: 0, reconciles: true, spendCapUsd: null },
      criteria: { satisfied: over.verdict === "pass" ? 2 : 1, total: 2 },
      incompleteStages: [],
      signed: null,
      pendingSignals: [],
    },
  } as unknown as RunDetail;
}

test("runs are numbered oldest first, with maker, checker, time and repairs", () => {
  const rows = compareRuns([
    detail("b", { startedAt: "2026-12-01T01:00:00Z", completedAt: "2026-12-01T01:30:00Z", verdict: "pass", harness: "claude-code", model: "claude-opus-5-5", checker: "gpt-6", cost: 4 }),
    detail("a", { startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:10:05Z", verdict: "fail", harness: "codex", model: "gpt-6", checker: "claude-opus-5-5", cost: 2, repairs: 3 }),
  ]);
  assert.deepEqual(rows.map((r) => [r.runId, r.ordinal]), [["a", 1], ["b", 2]]);
  assert.equal(rows[0]!.maker, "codex · gpt-6");
  assert.equal(rows[0]!.checker, "claude-opus-5-5");
  assert.equal(rows[0]!.durationSeconds, 605);
  assert.deepEqual(rows[0]!.repairs, { taken: 3, cap: 3 });
  assert.deepEqual(rows[1]!.criteria, { satisfied: 2, total: 2 });
});

test("marks go only to passing runs, and only when at least two passed and they differ", () => {
  const rows = compareRuns([
    detail("a", { startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:20:00Z", verdict: "pass", cost: 1, repairs: 1 }),
    detail("b", { startedAt: "2026-12-01T01:00:00Z", completedAt: "2026-12-01T01:05:00Z", verdict: "pass", cost: 3, repairs: 1 }),
    detail("c", { startedAt: "2026-12-01T02:00:00Z", completedAt: "2026-12-01T02:01:00Z", verdict: "fail", cost: 0.5 }),
  ]);
  assert.deepEqual(rows.find((r) => r.runId === "a")!.marks, ["cheapest_pass"]);
  assert.deepEqual(rows.find((r) => r.runId === "b")!.marks, ["fastest_pass"]);
  assert.deepEqual(rows.find((r) => r.runId === "c")!.marks, [], "a failed run is never the best, however cheap");

  const onePass = compareRuns([
    detail("a", { startedAt: "2026-12-01T00:00:00Z", completedAt: "2026-12-01T00:20:00Z", verdict: "pass" }),
    detail("b", { startedAt: "2026-12-01T01:00:00Z", completedAt: "2026-12-01T01:05:00Z", verdict: "fail" }),
  ]);
  assert.ok(onePass.every((r) => r.marks.length === 0), "one pass is not a comparison");
});

test("a run still working has no duration and sorts by when it started; unstarted runs go last", () => {
  const rows = compareRuns([
    detail("queued", { startedAt: null, state: "CREATED" }),
    detail("live", { startedAt: "2026-12-01T00:00:00Z", state: "IMPLEMENTING", harness: "codex" }),
  ]);
  assert.deepEqual(rows.map((r) => r.runId), ["live", "queued"]);
  assert.equal(rows[0]!.durationSeconds, null);
  assert.equal(rows[0]!.maker, "codex · m", "the agent run's model when intake froze none");
  assert.equal(rows[1]!.maker, "not started");
});

test("durations read like a person would say them", () => {
  assert.equal(duration(null), "—");
  assert.equal(duration(42), "42s");
  assert.equal(duration(605), "10m 5s");
  assert.equal(duration(3 * 3600 + 120), "3h 2m");
});
