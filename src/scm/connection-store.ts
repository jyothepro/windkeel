import type { Pool } from "pg";
import type { Queryable } from "../factory/db/transaction.js";

type Row = Record<string, unknown>;

const SELECT = `select c.*, r.owner, r.name, r.clone_url
  from scm_repository_connection c join repository r on r.id = c.repository_id`;

export async function selectConnectionById(db: Pick<Pool, "query">, id: string): Promise<Row | undefined> {
  return (await db.query(`${SELECT} where c.id = $1`, [id])).rows[0];
}

export async function selectConnectionByRepository(db: Queryable, owner: string, name: string): Promise<Row | undefined> {
  return (await db.query(`${SELECT} where r.owner = $1 and r.name = $2`, [owner, name])).rows[0];
}

export async function selectConnectionByCloneUrl(db: Queryable, cloneUrl: string): Promise<Row | undefined> {
  return (await db.query(`${SELECT} where r.clone_url = $1`, [cloneUrl])).rows[0];
}

export interface ConnectionRowInput {
  id: string;
  organizationId: string;
  repositoryId: string;
  provider: string;
  host: string;
  externalId: string;
  sealed: { api: string; push: string; read: string };
  last4: { api: string; push: string; read: string };
  keypairId: string;
  createdByPrincipalId: string | null;
}

export async function upsertConnectionRow(db: Queryable, row: ConnectionRowInput): Promise<Row> {
  const { rows } = await db.query(
    `insert into scm_repository_connection
       (id, organization_id, repository_id, provider, host, external_id, sealed_api_token, sealed_push_token,
        sealed_read_token, keypair_id, api_last4, push_last4, read_last4, created_by_principal_id)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
     on conflict (id) do update
       set external_id       = excluded.external_id,
           sealed_api_token  = excluded.sealed_api_token,
           sealed_push_token = excluded.sealed_push_token,
           sealed_read_token = excluded.sealed_read_token,
           keypair_id        = excluded.keypair_id,
           api_last4         = excluded.api_last4,
           push_last4        = excluded.push_last4,
           read_last4        = excluded.read_last4,
           updated_at        = clock_timestamp()
     returning *`,
    [
      row.id,
      row.organizationId,
      row.repositoryId,
      row.provider,
      row.host,
      row.externalId,
      row.sealed.api,
      row.sealed.push,
      row.sealed.read,
      row.keypairId,
      row.last4.api,
      row.last4.push,
      row.last4.read,
      row.createdByPrincipalId,
    ],
  );
  return rows[0]!;
}

export async function selectOrganizationConnectionRows(db: Queryable, organizationId: string): Promise<Row[]> {
  return (await db.query(`${SELECT} where c.organization_id = $1 order by r.owner, r.name`, [organizationId])).rows;
}

export async function selectConnectionIdForRepository(
  db: Queryable,
  repositoryId: string,
): Promise<{ id: string; organizationId: string } | null> {
  const { rows } = await db.query("select id, organization_id from scm_repository_connection where repository_id = $1", [
    repositoryId,
  ]);
  const row = rows[0];
  return row ? { id: row.id as string, organizationId: row.organization_id as string } : null;
}

export async function repositoryGrantedOutsideAccount(
  db: Queryable,
  repositoryId: string,
  organizationId: string,
): Promise<boolean> {
  const { rows } = await db.query(
    `select 1 from repository_grant g join organization o on o.id = g.organization_id
      where g.repository_id = $1 and o.account_id <> (select account_id from organization where id = $2)
      limit 1`,
    [repositoryId, organizationId],
  );
  return rows.length > 0;
}

export async function deleteConnectionRow(
  db: Queryable,
  organizationId: string,
  connectionId: string,
): Promise<{ repositoryId: string } | null> {
  const { rows } = await db.query(
    "delete from scm_repository_connection where id = $1 and organization_id = $2 returning repository_id",
    [connectionId, organizationId],
  );
  return rows[0] ? { repositoryId: rows[0].repository_id as string } : null;
}

export async function deleteRepositoryGrants(db: Queryable, repositoryId: string): Promise<void> {
  await db.query("delete from repository_grant where repository_id = $1", [repositoryId]);
}

