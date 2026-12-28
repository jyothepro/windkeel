import type { Pool } from "pg";
import { withTransaction } from "../factory/db/transaction.js";
import {
  getEngineeringRun,
  getEngineeringTask,
  lockEngineeringTask,
  updateEngineeringTask,
  type EngineeringTask,
} from "../factory/repositories.js";
import { splitProposalOf, type SplitProposal } from "../factory/task-split.js";
import type { NormalisedBatch } from "./batch-input.js";
import { DEFAULT_MAX_CONCURRENCY } from "./rails.js";
import { insertBatch } from "./store.js";

function splitBatchInput(
  task: EngineeringTask,
  plan: SplitProposal,
  approval: { at: Date; by: string },
  options: { sourceUrl: string | null; wallClockCapSeconds: number },
): NormalisedBatch {
  const generated = plan.criteriaWrittenByModel;
  return {
    kind: "fanout",
    title: task.title,
    description: task.description,
    template: {
      riskLevel: task.riskLevel,
      criteria: [],
      spendCapUsd: plan.sliceSpendCapUsd,
      wallClockCapSeconds: options.wallClockCapSeconds,
      ...(task.modelOverride ? { modelOverride: task.modelOverride } : {}),
      ...(task.playbook ? { playbook: task.playbook } : {}),
      ...(generated
        ? {
            approvedCriteria: {
              generatedBy: plan.generatedBy,
              approvedAt: approval.at.toISOString(),
              approvedBy: approval.by,
            },
          }
        : {}),
    },
    maxConcurrency: DEFAULT_MAX_CONCURRENCY,
    batchSpendCapUsd: plan.totalSpendCapUsd,
    stopOnFailureRatio: null,
    items: plan.slices.map((slice, i) => ({
      repositoryId: task.repositoryId,
      spec: {
        title: slice.title,
        description: sliceBrief(task, plan, i, options.sourceUrl),
        criteria: slice.criteria,
        ownedPaths: slice.ownedPaths,
      },
    })),
    parentTaskId: task.id,
  };
}

function sliceBrief(task: EngineeringTask, plan: SplitProposal, index: number, sourceUrl: string | null): string {
  const slice = plan.slices[index]!;
  const others = plan.slices.filter((_, i) => i !== index);
  return [
    slice.description,
    "",
    "## Part of a larger task",
    "",
    `This is sub-task ${index + 1} of ${plan.slices.length} of "${task.title}"${sourceUrl ? ` (${sourceUrl})` : ""}. ` +
      "The others run at the same time on their own branches, so do not do their work and do not rely on it:",
    "",
    ...others.map((other) => `- ${other.title} (owns ${other.ownedPaths.join(", ")})`),
  ].join("\n");
}

export async function approveSplit(
  pool: Pool,
  engineeringRunId: string,
  approval: { at: Date; by: string },
  sourceUrl: string | null,
): Promise<SplitProposal> {
  return withTransaction(pool, async (client) => {
    const run = await getEngineeringRun(client, engineeringRunId);
    if (!run) throw new Error(`approving a split: engineering_run ${engineeringRunId} not found`);
    await lockEngineeringTask(client, run.taskId);
    const task = await getEngineeringTask(client, run.taskId);
    const plan = task ? splitProposalOf(task, engineeringRunId) : null;
    if (!task || !plan) throw new Error(`approving a split: run ${engineeringRunId} proposed none`);
    if (plan.state === "approved") return plan;
    const batch = await insertBatch(
      client,
      task.organizationId,
      splitBatchInput(task, plan, approval, { sourceUrl, wallClockCapSeconds: run.wallClockCapSeconds }),
      task.createdByPrincipalId,
    );
    const approved: SplitProposal = {
      ...plan,
      state: "approved",
      approvedAt: approval.at.toISOString(),
      approvedBy: approval.by,
      batchId: batch.id,
    };
    await updateEngineeringTask(client, task.id, { splitPlan: approved });
    return approved;
  });
}
