import {
  listModelSwitches,
  modelSwitchState,
  parseTaskModelOverride,
  requestModelSwitch,
  SWITCHABLE_STATES,
  switchedModels,
  switchRequestOf,
  type ModelSwitch,
} from "@windkeel/factory/models";
import { listAgentRuns } from "@windkeel/factory/repositories";
import { FEED_START, TERMINAL_STATES } from "@windkeel/factory/runs";
import { recordAuditEvent, runInOrganization, runRepositoryGranted } from "@windkeel/factory/tenancy";
import { lockRunStatus } from "../stores/run-store.js";
import {
  accepted,
  auditOf,
  badRequest,
  conflict,
  currentCursor,
  harnessesOf,
  notFound,
  refusedHarness,
  repositoryNoLongerGranted,
  type ApiDeps,
  type ApiResult,
  type Scope,
} from "./common.js";
import { transact } from "./transact.js";

export async function switchRunModel(deps: ApiDeps, scope: Scope, runId: string, body: unknown): Promise<ApiResult> {
  const row = await runInOrganization(deps.pool, scope.organizationId, runId);
  if (!row) return notFound("run");
  if (!(await runRepositoryGranted(deps.pool, runId))) return repositoryNoLongerGranted();

  const request = switchRequestOf(parseTaskModelOverride(body));
  if (!request) return badRequest("maker is required: the model to switch the run to", "missing_maker");
  const unavailable = refusedHarness(deps, request);
  if (unavailable) return unavailable;
  const closed = switchRefusal(row.status);
  if (closed) return closed;
  if (!row.modelConfig) {
    return conflict("the run has no recorded model choice to switch from; run the task again on the other model", "no_model_config");
  }

  const next = await switchedModels(deps.pool, {
    organizationId: scope.organizationId,
    current: row.modelConfig,
    request,
    harnesses: Object.fromEntries(harnessesOf(deps).map((harness) => [harness.id, "enabled"])),
    currentHasRun: (await listAgentRuns(deps.pool, runId)).length > 0,
  });

  const queued = await transact(deps.pool, async (client, rollback: (answer: ApiResult) => never) => {
    const status = (await lockRunStatus(client, runId)) ?? row.status;
    const refused = switchRefusal(status);
    if (refused) return rollback(refused);
    const change = await requestModelSwitch(client, {
      engineeringRunId: runId,
      actor: scope.actor,
      actorPrincipalId: scope.principalId,
      request,
    });
    await recordAuditEvent(client, {
      organizationId: scope.organizationId,
      ...auditOf(scope),
      action: "run.model_switch_requested",
      target: { type: "run", id: runId },
      detail: { modelSwitchId: change.id, from: row.modelConfig!.maker.model, to: next.maker.model, state: status },
    });
    return { change, status };
  });
  if (!("change" in queued)) return queued;

  return accepted({
    engineeringRunId: runId,
    outcome: "queued",
    cursor: await currentCursor(deps.pool, runId, FEED_START),
    modelSwitch: view(queued.change, queued.status),
    note:
      queued.status === "IMPLEMENTING"
        ? `${row.modelConfig.maker.model} finishes its current turn and its work is committed; then ${next.maker.model} continues from there, before anything is verified`
        : `${next.maker.model} takes the run's next turn. If verification passes there is no next turn, and the switch goes unused`,
  });
}

function switchRefusal(status: string): ApiResult | null {
  if (TERMINAL_STATES.has(status as never)) return conflict(`run is ${status}; run the task again on the other model`, "run_terminal");
  if (SWITCHABLE_STATES.has(status)) return null;
  return conflict(`run is ${status}; its model can be switched while it is ${[...SWITCHABLE_STATES].join(" or ")}`, "maker_not_listening");
}

export async function modelSwitchesOf(deps: ApiDeps, runId: string, status: string): Promise<ReturnType<typeof view>[]> {
  return (await listModelSwitches(deps.pool, runId)).map((item) => view(item, status));
}

function view(item: ModelSwitch, status: string) {
  const state = modelSwitchState(item, status);
  return {
    id: item.id,
    actor: item.actor,
    state,
    from: item.fromMaker?.model ?? null,
    to: item.toMaker?.model ?? item.requested.maker.model,
    requestedAt: item.requestedAt,
    appliedAt: item.appliedAt,
    reason: item.refusedReason,
  };
}
