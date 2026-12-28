import { createBitbucketIntakeSource, createGitLabIntakeSource, registerIntakeSource } from "@windkeel/factory/intake";
import { startScmIssueEvent } from "@windkeel/factory/workflow";
import { intakeSignaller } from "./intake-enqueuer.js";

export function registerScmIntakeSources(): void {
  const deps = { control: intakeSignaller, startIssueEvent: startScmIssueEvent };
  registerIntakeSource(createGitLabIntakeSource(deps));
  registerIntakeSource(createBitbucketIntakeSource(deps));
}
