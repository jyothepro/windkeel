import { splitProposalOf, type SplitPlan, type SplitProposal } from "./task-split.js";

export interface ReportedSplit extends Omit<SplitProposal, "runId" | "approvedAt" | "approvedBy" | "batchId"> {
  approvedAt: string | null;
  approvedBy: string | null;
  batchId: string | null;
}

export function reportSplit(task: { splitPlan: SplitPlan | null }, engineeringRunId: string): ReportedSplit | null {
  const plan = splitProposalOf(task, engineeringRunId);
  if (!plan) return null;
  const { runId: _runId, approvedAt, approvedBy, batchId, ...rest } = plan;
  return { ...rest, approvedAt: approvedAt ?? null, approvedBy: approvedBy ?? null, batchId: batchId ?? null };
}

export function splitLines(
  report: { split?: ReportedSplit | null; ownedPaths?: string[] | null },
  row: (label: string, value: string) => string,
): string[] {
  const lines: string[] = [];
  if (report.ownedPaths) lines.push(row("Owns", report.ownedPaths.join(", ")));
  const split = report.split;
  if (!split) return lines;
  lines.push(
    row(
      "Split",
      split.state === "approved"
        ? `${split.slices.length} sub-tasks, approved by ${split.approvedBy ?? "—"} (batch ${split.batchId ?? "—"})`
        : `${split.slices.length} sub-tasks proposed by ${split.generatedBy}, waiting for approval`,
    ),
    ...split.slices.map((s, i) => `  ${i + 1}. ${s.title} — owns ${s.ownedPaths.join(", ")}`),
  );
  return lines;
}
