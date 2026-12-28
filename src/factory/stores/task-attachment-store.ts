import type { Queryable } from "../db/transaction.js";

type Row = Record<string, unknown>;

export interface TaskAttachmentInsert {
  organizationId: string;
  uploadedByPrincipalId: string | null;
  name: string;
  mediaType: string;
  sha256: string;
  bytes: number;
}

export async function insertTaskAttachmentRow(db: Queryable, v: TaskAttachmentInsert): Promise<Row> {
  const { rows } = await db.query(
    `insert into task_attachment (organization_id, uploaded_by_principal_id, name, media_type, sha256, bytes)
     values ($1, $2, $3, $4, $5, $6)
     returning *`,
    [v.organizationId, v.uploadedByPrincipalId, v.name, v.mediaType, v.sha256, v.bytes],
  );
  return rows[0] as Row;
}

export async function countUnboundAttachments(db: Queryable, organizationId: string): Promise<number> {
  const { rows } = await db.query(
    "select count(*)::int as n from task_attachment where organization_id = $1 and engineering_task_id is null",
    [organizationId],
  );
  return Number((rows[0] as Row)["n"]);
}

export async function deleteUnboundAttachmentRow(db: Queryable, id: string): Promise<void> {
  await db.query("delete from task_attachment where id = $1 and engineering_task_id is null", [id]);
}

export async function bindAttachmentRows(
  db: Queryable,
  v: { organizationId: string; taskId: string; ids: readonly string[]; claimHours: number },
): Promise<number> {
  const { rowCount } = await db.query(
    `update task_attachment
        set engineering_task_id = $2, position = array_position($3::uuid[], id)
      where organization_id = $1
        and id = any($3::uuid[])
        and engineering_task_id is null
        and created_at > now() - ($4::int * interval '1 hour')`,
    [v.organizationId, v.taskId, v.ids, v.claimHours],
  );
  return rowCount ?? 0;
}

export async function selectTaskAttachmentRows(db: Queryable, taskId: string): Promise<Row[]> {
  const { rows } = await db.query("select * from task_attachment where engineering_task_id = $1 order by position", [taskId]);
  return rows as Row[];
}

export async function selectAbandonedAttachmentRows(db: Queryable, now: Date, hours: number): Promise<Row[]> {
  const { rows } = await db.query(
    `select * from task_attachment
      where engineering_task_id is null and created_at <= $1::timestamptz - ($2::int * interval '1 hour')
      order by created_at, id`,
    [now, hours],
  );
  return rows as Row[];
}

export async function selectExpiredAttachmentRows(db: Queryable, now: Date, retentionDays: number): Promise<Row[]> {
  const { rows } = await db.query(
    `select a.* from task_attachment a
      where a.engineering_task_id is not null
        and a.pruned_at is null
        and a.created_at <= $1::timestamptz - ($2::int * interval '1 day')
        and not exists (
          select 1 from engineering_run r
           where r.task_id = a.engineering_task_id
             and (r.completed_at is null or r.completed_at > $1::timestamptz - ($2::int * interval '1 day'))
        )
      order by a.created_at, a.id`,
    [now, retentionDays],
  );
  return rows as Row[];
}

export async function markAttachmentPruned(db: Queryable, id: string, at: Date): Promise<void> {
  await db.query("update task_attachment set pruned_at = $2 where id = $1", [id, at]);
}
