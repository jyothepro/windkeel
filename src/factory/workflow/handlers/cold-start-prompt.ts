import type { SandboxHandle } from "../../../sandbox/provider.js";
import { getEngineeringRun, type EngineeringTask } from "../../repositories.js";
import { followUpFeedback, renderFollowUpSection } from "../../review-fix.js";
import { placeTaskAttachments, type SandboxAttachment } from "../../task-attachments.js";
import type { MakerRoute } from "../maker-route.js";
import type { StageDeps } from "../stage-deps.js";
import { buildMakerPrompt, type MakerPromptBrowser, type MakerPromptDesktop } from "./implementing-prompt.js";

export interface ColdStart {
  engineeringRunId: string;
  task: EngineeringTask;
  handle: SandboxHandle;
  route: MakerRoute;
  knowledge?: string;
  browser?: MakerPromptBrowser | undefined;
  desktop?: MakerPromptDesktop | undefined;
  attachments?: SandboxAttachment[];
}

export async function coldStartPrompt(deps: Pick<StageDeps, "pool" | "evidence">, start: ColdStart): Promise<string> {
  const attachments =
    start.attachments ?? (await placeTaskAttachments(deps.pool, { taskId: start.task.id, handle: start.handle, storage: deps.evidence }));
  const prompt = buildMakerPrompt(
    start.task,
    start.knowledge,
    start.browser,
    attachments,
    (start.route.route.mcpServers ?? []).map((server) => server.name),
    start.desktop,
  );
  const followUp = (await getEngineeringRun(deps.pool, start.engineeringRunId))?.followUp;
  return followUp ? `${prompt}\n\n${renderFollowUpSection(followUp, await followUpFeedback(deps.pool, start.engineeringRunId))}` : prompt;
}
