import type { ScmIssueEvent } from "../../intake/scm-issue-event.js";

async function applyScmIssueEventStep(event: ScmIssueEvent): Promise<{ intent: string }> {
  "use step";
  const deployed = await import("./deployed-runner.js");
  const events = await import("../../intake/scm-issue-event.js");
  const { intent } = await events.applyScmIssueEvent(await deployed.scmEventDepsFromEnvironment(), event);
  return { intent };
}

export async function orqonScmIssueEventFlow(event: ScmIssueEvent): Promise<{ intent: string }> {
  "use workflow";
  return await applyScmIssueEventStep(event);
}
