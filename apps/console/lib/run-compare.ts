import type { RunDetail } from "./types.ts";

export const COMPARE_LIMIT = 8;

export interface ComparedRun {
  runId: string;
  ordinal: number;
  state: RunDetail["report"]["state"];
  terminal: boolean;
  verdict: "pass" | "warn" | "fail" | null;
  maker: string;
  checker: string | null;
  costUsd: number;
  durationSeconds: number | null;
  repairs: { taken: number; cap: number };
  criteria: { satisfied: number | null; total: number };
  marks: Array<"cheapest_pass" | "fastest_pass" | "fewest_repairs">;
}

export function compareRuns(details: readonly RunDetail[]): ComparedRun[] {
  const ordered = [...details].sort((a, b) => startOf(a) - startOf(b));
  const rows: ComparedRun[] = ordered.map((detail, index) => {
    const { report } = detail;
    return {
      runId: report.engineeringRunId,
      ordinal: index + 1,
      state: report.state,
      terminal: report.terminal,
      verdict: report.finalVerdict,
      maker: makerOf(detail),
      checker: checkerOf(detail),
      costUsd: report.cost.totalUsd,
      durationSeconds: durationOf(report.startedAt, report.completedAt),
      repairs: { taken: report.repairAttemptsTaken, cap: report.repairCap },
      criteria: { satisfied: report.criteria.satisfied, total: report.criteria.total },
      marks: [],
    };
  });
  const passed = rows.filter((r) => r.verdict === "pass");
  if (passed.length >= 2) {
    mark(passed, (r) => r.costUsd, "cheapest_pass");
    mark(
      passed.filter((r) => r.durationSeconds !== null),
      (r) => r.durationSeconds ?? Infinity,
      "fastest_pass",
    );
    mark(passed, (r) => r.repairs.taken, "fewest_repairs");
  }
  return rows;
}

export const MARK_LABEL: Record<ComparedRun["marks"][number], string> = {
  cheapest_pass: "Cheapest pass",
  fastest_pass: "Fastest pass",
  fewest_repairs: "Fewest repairs",
};

export function duration(seconds: number | null): string {
  if (seconds === null) return "—";
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${Math.round(seconds % 60)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

function mark(rows: ComparedRun[], key: (r: ComparedRun) => number, label: ComparedRun["marks"][number]) {
  if (rows.length === 0) return;
  const best = Math.min(...rows.map(key));
  const winners = rows.filter((r) => key(r) === best);
  if (winners.length === rows.length) return;
  for (const r of winners) r.marks.push(label);
}

function makerOf(detail: RunDetail): string {
  const implementer = detail.report.agentRuns.find((a) => a.role === "implementer");
  const harness = implementer?.workerType ?? null;
  const model = detail.modelConfig?.maker.model || implementer?.model || null;
  if (harness && model) return `${harness} · ${model}`;
  return harness ?? model ?? "not started";
}

function checkerOf(detail: RunDetail): string | null {
  const checker = detail.modelConfig?.checker[0];
  if (checker?.model) return checker.model;
  const reviewer = detail.report.agentRuns.find((a) => a.role === "reviewer");
  return reviewer?.model ?? null;
}

function startOf(detail: RunDetail): number {
  const started = detail.report.startedAt ? Date.parse(detail.report.startedAt) : NaN;
  return Number.isNaN(started) ? Number.MAX_SAFE_INTEGER : started;
}

function durationOf(start: string | null, end: string | null): number | null {
  if (!start || !end) return null;
  const ms = Date.parse(end) - Date.parse(start);
  return Number.isFinite(ms) && ms >= 0 ? ms / 1000 : null;
}
