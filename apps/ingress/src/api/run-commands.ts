import { runInOrganization, runRepositoryGranted } from "@windkeel/factory/tenancy";
import { FEED_START, GuidanceAnchorError, TERMINAL_STATES, parseGuidanceAnchor, type GuidanceAnchor } from "@windkeel/factory/runs";
import { type ApiDeps, type ApiResult, type Scope, accepted, acted, auditAfter, badRequest, commandResult, conflict, currentCursor, notFound, repositoryNoLongerGranted, stringField } from "./common.js";

export async function approveRun(deps: ApiDeps, scope: Scope, runId: string): Promise<ApiResult> {
  const exists = await runInOrganization(deps.pool, scope.organizationId, runId);
  if (!exists) return notFound("run");

  if (!(await runRepositoryGranted(deps.pool, runId))) return repositoryNoLongerGranted();
  const result = await deps.control.approve(runId, scope.actor);
  if (acted(result)) await auditAfter(deps, scope, { action: "run.approved", target: { type: "run", id: runId } });
  return commandResult(deps, runId, result);
}

export async function cancelRun(
  deps: ApiDeps,
  scope: Scope,
  runId: string,
  body: unknown,
): Promise<ApiResult> {
  const exists = await runInOrganization(deps.pool, scope.organizationId, runId);
  if (!exists) return notFound("run");
  const reason = stringField(body, "reason") ?? `cancelled via API by ${scope.actor}`;
  const result = await deps.control.cancel(runId, reason, scope.actor);
  if (acted(result)) {
    await auditAfter(deps, scope, { action: "run.cancelled", target: { type: "run", id: runId }, detail: { reason: reason.slice(0, 500) } });
  }
  return commandResult(deps, runId, result);
}

export async function sendRunMessage(
  deps: ApiDeps,
  scope: Scope,
  runId: string,
  body: unknown,
): Promise<ApiResult> {
  const exists = await runInOrganization(deps.pool, scope.organizationId, runId);
  if (!exists) return notFound("run");

  if (!(await runRepositoryGranted(deps.pool, runId))) return repositoryNoLongerGranted();

  const message = stringField(body, "message");
  if (message === undefined || message.trim() === "") {
    return badRequest("message is required and may not be empty", "missing_message");
  }
  let anchor: GuidanceAnchor | null;
  try {
    anchor = parseGuidanceAnchor(body && typeof body === "object" ? (body as Record<string, unknown>)["anchor"] : undefined);
  } catch (err) {
    if (err instanceof GuidanceAnchorError) return badRequest(err.message, err.code);
    throw err;
  }
  if (TERMINAL_STATES.has(exists.status)) {
    return conflict(`run is ${exists.status}; nothing is listening`, "run_terminal");
  }
  if (!MAKER_LISTENING.has(exists.status)) {
    return conflict(
      `run is ${exists.status}; a maker is only listening in ${[...MAKER_LISTENING].join(" or ")}`,
      "maker_not_listening",
    );
  }
  const result = await deps.control.message(runId, message, scope.actor, scope.principalId, anchor);
  return commandResult(deps, runId, result);
}

export async function fixRun(deps: ApiDeps, scope: Scope, runId: string, body: unknown): Promise<ApiResult> {
  const exists = await runInOrganization(deps.pool, scope.organizationId, runId);
  if (!exists) return notFound("run");
  if (!(await runRepositoryGranted(deps.pool, runId))) return repositoryNoLongerGranted();
  if (!deps.control.fix) return conflict("this deployment cannot start follow-up runs", "fix_unavailable");
  const notes = stringField(body, "notes") ?? null;
  const result = await deps.control.fix(runId, scope.actor, scope.principalId, notes);
  if (result.outcome !== "fixing" || !result.followUpRunId) {
    return conflict(result.reason ?? "the run cannot be fixed", result.code ?? "not_fixable");
  }
  const cursor = await currentCursor(deps.pool, result.followUpRunId, FEED_START);
  return accepted({ engineeringRunId: result.followUpRunId, outcome: "fixing", cursor, supersededRunId: runId });
}

const MAKER_LISTENING: ReadonlySet<string> = new Set(["IMPLEMENTING", "REPAIRING", "VERIFYING"]);
