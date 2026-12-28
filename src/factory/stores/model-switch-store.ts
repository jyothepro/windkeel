import type { Queryable } from "../db/transaction.js";

type Row = Record<string, unknown>;

const COLUMNS = `id, engineering_run_id, actor, requested, requested_at, applied_at, from_maker, to_maker,
                 base_revision, agent_run_id, refused_reason, replaced_at`;
const PENDING = "applied_at is null and refused_reason is null and replaced_at is null";

export async function replacePendingSwitchRows(db: Queryable, engineeringRunId: string): Promise<void> {
  await db.query(`update run_model_switch set replaced_at = now() where engineering_run_id = $1 and ${PENDING}`, [engineeringRunId]);
}

export async function insertSwitchRow(
  db: Queryable,
  input: { engineeringRunId: string; actor: string; actorPrincipalId: string | null; requestedJson: string },
): Promise<Row> {
  const { rows } = await db.query(
    `insert into run_model_switch (engineering_run_id, actor, actor_principal_id, requested)
       values ($1, $2, $3, $4) returning ${COLUMNS}`,
    [input.engineeringRunId, input.actor, input.actorPrincipalId, input.requestedJson],
  );
  return rows[0]!;
}

export async function selectSwitchRows(db: Queryable, engineeringRunId: string): Promise<Row[]> {
  const { rows } = await db.query(`select ${COLUMNS} from run_model_switch where engineering_run_id = $1 order by seq asc`, [engineeringRunId]);
  return rows;
}

export async function selectPendingSwitchRow(db: Queryable, engineeringRunId: string): Promise<Row | undefined> {
  const { rows } = await db.query(`select ${COLUMNS} from run_model_switch where engineering_run_id = $1 and ${PENDING}`, [engineeringRunId]);
  return rows[0];
}

export async function selectLatestAppliedSwitchRow(db: Queryable, engineeringRunId: string): Promise<Row | undefined> {
  const { rows } = await db.query(
    `select ${COLUMNS} from run_model_switch where engineering_run_id = $1 and applied_at is not null order by seq desc limit 1`,
    [engineeringRunId],
  );
  return rows[0];
}

export async function markSwitchRowApplied(
  db: Queryable,
  id: string,
  input: { fromMakerJson: string; toMakerJson: string; baseRevision: string | null },
): Promise<boolean> {
  const { rowCount } = await db.query(
    `update run_model_switch set applied_at = now(), from_maker = $2, to_maker = $3, base_revision = $4
      where id = $1 and ${PENDING}`,
    [id, input.fromMakerJson, input.toMakerJson, input.baseRevision],
  );
  return rowCount === 1;
}

export async function markSwitchRowRefused(db: Queryable, id: string, reason: string): Promise<void> {
  await db.query(`update run_model_switch set refused_reason = $2 where id = $1 and ${PENDING}`, [id, reason]);
}

export async function setSwitchRowAgentRun(db: Queryable, id: string, agentRunId: string): Promise<void> {
  await db.query("update run_model_switch set agent_run_id = $2 where id = $1", [id, agentRunId]);
}
