import type { PullRequestSignaller } from "@windkeel/factory/runs";
import { runEnqueuer, type RunEnqueuer } from "./windkeel-actions.js";

export function intakeDatabaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const url = env["DATABASE_POOL_URL"]?.trim() || env["DATABASE_URL"]?.trim();
  if (!url) throw new Error("DATABASE_POOL_URL (or DATABASE_URL) is not set");
  return url;
}

let enqueuer: RunEnqueuer | null = null;

function intakeEnqueuer(): RunEnqueuer {
  enqueuer ??= runEnqueuer({ connectionString: intakeDatabaseUrl() });
  return enqueuer;
}

export function intakeStartRun(engineeringRunId: string): Promise<{ enqueued: boolean }> {
  return intakeEnqueuer().startRun(engineeringRunId);
}

export const intakeSignaller: PullRequestSignaller = {
  signal: (engineeringRunId, signal) => intakeEnqueuer().signal(engineeringRunId, signal),
};
