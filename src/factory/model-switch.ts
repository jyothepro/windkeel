import type { Pool, PoolClient } from "pg";
import { vendorOf, type ModelProvider } from "@windkeel/verification/providers/catalog.js";
import { harnessProviderRefusal } from "../worker/descriptor.js";
import {
  deriveVendor,
  independenceOf,
  ModelPolicyError,
  usableCredential,
  type RunModelChoice,
  type RunModelConfig,
  type TaskModelChoice,
  type TaskModelOverride,
} from "./model-policy.js";
import { TERMINAL_STATES, type RunState } from "./run-state-machine.js";
import { withTransaction } from "./db/transaction.js";
import {
  insertSwitchRow,
  markSwitchRowRefused,
  replacePendingSwitchRows,
  selectLatestAppliedSwitchRow,
  selectPendingSwitchRow,
  selectSwitchRows,
  setSwitchRowAgentRun,
} from "./stores/model-switch-store.js";

type Db = Pool | PoolClient;

export type ModelSwitchState = "pending" | "applied" | "refused" | "replaced" | "unused";

export interface ModelSwitchRequest {
  maker: TaskModelChoice;
  checker?: TaskModelChoice[];
}

export interface ModelSwitch {
  id: string;
  engineeringRunId: string;
  actor: string;
  requested: ModelSwitchRequest;
  requestedAt: Date;
  appliedAt: Date | null;
  fromMaker: RunModelConfig["maker"] | null;
  toMaker: RunModelConfig["maker"] | null;
  baseRevision: string | null;
  agentRunId: string | null;
  refusedReason: string | null;
  replacedAt: Date | null;
}

export const SWITCHABLE_STATES: ReadonlySet<string> = new Set(["IMPLEMENTING", "REPAIRING", "VERIFYING"]);

export function switchRequestOf(override: TaskModelOverride | null): ModelSwitchRequest | null {
  return override?.maker ? { maker: override.maker, ...(override.checker ? { checker: override.checker } : {}) } : null;
}

export async function requestModelSwitch(
  db: Db,
  input: { engineeringRunId: string; actor: string; actorPrincipalId?: string | null; request: ModelSwitchRequest },
): Promise<ModelSwitch> {
  return withTransaction(db, async (tx) => {
    await replacePendingSwitchRows(tx, input.engineeringRunId);
    return mapRow(
      await insertSwitchRow(tx, {
        engineeringRunId: input.engineeringRunId,
        actor: input.actor,
        actorPrincipalId: input.actorPrincipalId ?? null,
        requestedJson: JSON.stringify(input.request),
      }),
    );
  });
}

export async function listModelSwitches(db: Db, engineeringRunId: string): Promise<ModelSwitch[]> {
  return (await selectSwitchRows(db, engineeringRunId)).map(mapRow);
}

export async function pendingModelSwitch(db: Db, engineeringRunId: string): Promise<ModelSwitch | null> {
  const row = await selectPendingSwitchRow(db, engineeringRunId);
  return row ? mapRow(row) : null;
}

export async function latestAppliedSwitch(db: Db, engineeringRunId: string): Promise<ModelSwitch | null> {
  const row = await selectLatestAppliedSwitchRow(db, engineeringRunId);
  return row ? mapRow(row) : null;
}

export async function refuseModelSwitch(db: Db, id: string, reason: string): Promise<void> {
  await markSwitchRowRefused(db, id, reason);
}

export async function bindSwitchTurn(db: Db, id: string, agentRunId: string): Promise<void> {
  await setSwitchRowAgentRun(db, id, agentRunId);
}

export function modelSwitchState(item: ModelSwitch, runState: RunState | string): ModelSwitchState {
  if (item.appliedAt) return "applied";
  if (item.refusedReason) return "refused";
  if (item.replacedAt) return "replaced";
  return TERMINAL_STATES.has(runState as RunState) ? "unused" : "pending";
}

export async function switchedModels(
  db: Db,
  input: {
    organizationId: string;
    current: RunModelConfig;
    request: ModelSwitchRequest;
    harnesses: Readonly<Record<string, string>>;
    currentHasRun: boolean;
    now?: Date;
  },
): Promise<RunModelConfig> {
  const { current, request } = input;
  const choice = await resolveChoice(db, input.organizationId, request.maker, current.maker);
  const harnessId = harnessFor(request.maker.harness, current, choice.provider, Object.keys(input.harnesses));
  const { worker: _worker, harness: _harness, ...currentChoice } = current.maker;
  const currentHarness = current.maker.harness?.id ?? current.maker.worker;
  if (sameModel(choice, currentChoice) && harnessId === currentHarness) {
    throw new ModelPolicyError(409, "same_model", `the run is already on ${choice.model}`);
  }
  const checker = request.checker
    ? await Promise.all(request.checker.map((item) => resolveChoice(db, input.organizationId, item, current.checker[0])))
    : current.checker;
  const next: RunModelConfig = {
    ...current,
    maker: {
      ...choice,
      ...(harnessId ? { worker: harnessId } : {}),
      ...(harnessId && (current.maker.harness || harnessId !== currentHarness)
        ? { harness: harnessId === current.maker.harness?.id ? current.maker.harness : { id: harnessId, version: input.harnesses[harnessId] ?? "unversioned" } }
        : {}),
    },
    checker,
    ...(input.currentHasRun ? { earlierMakers: withEarlierMaker(current.earlierMakers ?? [], current.maker) } : {}),
    resolvedAt: (input.now ?? new Date()).toISOString(),
  };
  const dependent = independenceOf(next);
  if (dependent) {
    throw new ModelPolicyError(
      422,
      "no_independent_checker",
      `${dependent}. The change keeps what every model on this run wrote, so its checker must be from another vendor than all of them; ` +
        "name a checker from a third vendor with the switch, or start a new run on the other model",
    );
  }
  return next;
}

const sameModel = (a: RunModelChoice, b: RunModelChoice): boolean =>
  a.model === b.model && a.provider === b.provider && (a.baseUrl ?? null) === (b.baseUrl ?? null) && (a.credentialId ?? null) === (b.credentialId ?? null);

function withEarlierMaker(
  earlier: NonNullable<RunModelConfig["earlierMakers"]>,
  maker: RunModelConfig["maker"],
): NonNullable<RunModelConfig["earlierMakers"]> {
  return earlier.some((m) => m.vendor === maker.vendor && m.model === maker.model) ? earlier : [...earlier, maker];
}

function vendorNamed(model: string): string | null {
  try {
    return vendorOf({ provider: "openai-compatible", model });
  } catch {
    return null;
  }
}

const FIRST_PARTY: ReadonlySet<string> = new Set(["openai", "anthropic"]);

async function resolveChoice(
  db: Db,
  organizationId: string,
  choice: TaskModelChoice,
  base: RunModelChoice | undefined,
): Promise<RunModelChoice> {
  if (choice.credentialId) {
    const credential = await usableCredential(db, organizationId, choice.credentialId);
    if (choice.provider !== undefined && choice.provider !== credential.provider) {
      throw new ModelPolicyError(400, "invalid_model_policy", `model credential "${credential.label}" is for ${credential.provider}, not ${choice.provider}`);
    }
    const provider = credential.provider as ModelProvider;
    const declaredVendor = choice.declaredVendor ?? credential.declaredVendor ?? undefined;
    return {
      provider,
      vendor: deriveVendor(provider, choice.model, declaredVendor),
      model: choice.model,
      ...(credential.baseUrl ? { baseUrl: credential.baseUrl } : {}),
      credentialId: credential.id,
      credentialLabel: credential.label,
      ...(declaredVendor ? { declaredVendor } : {}),
      keySource: "customer",
      source: "run",
    };
  }
  const inherits = choice.provider === undefined && choice.credentialId === undefined;
  const named = vendorNamed(choice.model);
  if (inherits && base && !(FIRST_PARTY.has(base.provider) && named !== null && named !== base.provider)) {
    if (base.credentialId) await usableCredential(db, organizationId, base.credentialId);
    const { declaredVendor: _dropped, ...rest } = base;
    return {
      ...pickChoice(rest),
      vendor: deriveVendor(base.provider, choice.model, choice.declaredVendor),
      model: choice.model,
      ...(choice.declaredVendor ? { declaredVendor: choice.declaredVendor } : {}),
      source: "run",
    };
  }
  const provider = choice.provider ?? (named !== null && FIRST_PARTY.has(named) ? named : undefined);
  if (!provider) {
    throw new ModelPolicyError(400, "invalid_model_policy", `${choice.model} needs a provider or a model credential: it is not a model ${base?.provider ?? "this run's provider"} serves`);
  }
  if (inherits && base?.keySource === "customer") {
    throw new ModelPolicyError(
      400,
      "invalid_model_policy",
      `${choice.model} is ${named}'s model and this run uses your ${base.provider} key "${base.credentialLabel ?? base.credentialId}"; name the model credential to use`,
    );
  }
  return {
    provider: provider as ModelProvider,
    vendor: deriveVendor(provider as ModelProvider, choice.model, choice.declaredVendor),
    model: choice.model,
    ...(base?.provider === provider && base.keySource === "orqon" && base.baseUrl ? { baseUrl: base.baseUrl } : {}),
    ...(choice.declaredVendor ? { declaredVendor: choice.declaredVendor } : {}),
    keySource: "orqon",
    source: "run",
  };
}

function pickChoice(base: Omit<RunModelChoice, "declaredVendor">): Omit<RunModelChoice, "declaredVendor"> {
  return {
    provider: base.provider,
    vendor: base.vendor,
    model: base.model,
    ...(base.baseUrl ? { baseUrl: base.baseUrl } : {}),
    ...(base.credentialId ? { credentialId: base.credentialId } : {}),
    ...(base.credentialLabel ? { credentialLabel: base.credentialLabel } : {}),
    keySource: base.keySource,
    source: base.source,
  };
}

function harnessFor(requested: string | undefined, current: RunModelConfig, provider: string, registered: readonly string[]): string | undefined {
  if (requested) {
    if (!registered.includes(requested)) {
      throw new ModelPolicyError(422, "harness_unavailable", `${requested} is not a maker harness this deployment enables (it enables ${registered.join(", ")})`);
    }
    const refusal = harnessProviderRefusal(requested, provider);
    if (refusal) throw new ModelPolicyError(422, "harness_incompatible", refusal);
    return requested;
  }
  const running = current.maker.harness?.id ?? current.maker.worker;
  if (!running) return undefined;
  const refusal = harnessProviderRefusal(running, provider);
  if (!refusal) return running;
  const other = registered.find((id) => id !== running && harnessProviderRefusal(id, provider) === null);
  if (!other) throw new ModelPolicyError(422, "harness_incompatible", `${refusal}, and this deployment enables no harness that can`);
  return other;
}

function mapRow(row: Record<string, unknown>): ModelSwitch {
  return {
    id: row["id"] as string,
    engineeringRunId: row["engineering_run_id"] as string,
    actor: row["actor"] as string,
    requested: row["requested"] as ModelSwitchRequest,
    requestedAt: row["requested_at"] as Date,
    appliedAt: (row["applied_at"] as Date | null) ?? null,
    fromMaker: (row["from_maker"] as RunModelConfig["maker"] | null) ?? null,
    toMaker: (row["to_maker"] as RunModelConfig["maker"] | null) ?? null,
    baseRevision: (row["base_revision"] as string | null) ?? null,
    agentRunId: (row["agent_run_id"] as string | null) ?? null,
    refusedReason: (row["refused_reason"] as string | null) ?? null,
    replacedAt: (row["replaced_at"] as Date | null) ?? null,
  };
}
