import type { Queryable } from "../db/transaction.js";

type Row = Record<string, unknown>;

const VIEW_COLUMNS = `id, organization_id, repository_id, name, url, auth_header, keypair_id, last4,
  enabled, created_by_principal_id, created_at, updated_at`;

export interface SealedMcpCredential {
  header: string;
  sealed: string;
  keypairId: string;
  last4: string;
}

export interface McpServerInsert {
  id: string;
  organizationId: string;
  repositoryId: string | null;
  name: string;
  url: string;
  credential: SealedMcpCredential | null;
  createdByPrincipalId: string | null;
}

export async function lockOrganizationMcpServers(db: Queryable, organizationId: string): Promise<number> {
  await db.query("select id from organization where id = $1 for update", [organizationId]);
  const { rows } = await db.query("select count(*)::int as n from mcp_server where organization_id = $1", [organizationId]);
  return rows[0]!["n"] as number;
}

export async function organizationGrantsRepository(db: Queryable, organizationId: string, repositoryId: string): Promise<boolean> {
  const { rows } = await db.query(
    "select 1 from repository_grant where organization_id = $1 and repository_id = $2",
    [organizationId, repositoryId],
  );
  return rows.length > 0;
}

export async function insertMcpServerRow(db: Queryable, v: McpServerInsert): Promise<Row> {
  const { rows } = await db.query(
    `insert into mcp_server
       (id, organization_id, repository_id, name, url, auth_header, sealed_value, keypair_id, last4, created_by_principal_id)
       values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     returning ${VIEW_COLUMNS}`,
    [
      v.id,
      v.organizationId,
      v.repositoryId,
      v.name,
      v.url,
      v.credential?.header ?? null,
      v.credential?.sealed ?? null,
      v.credential?.keypairId ?? null,
      v.credential?.last4 ?? null,
      v.createdByPrincipalId,
    ],
  );
  return rows[0]!;
}

export async function selectMcpServerRows(db: Queryable, organizationId: string): Promise<Row[]> {
  const { rows } = await db.query(
    `select ${VIEW_COLUMNS} from mcp_server where organization_id = $1 order by name asc`,
    [organizationId],
  );
  return rows;
}

export async function selectMcpServerRow(db: Queryable, organizationId: string, serverId: string): Promise<Row | undefined> {
  const { rows } = await db.query(
    `select ${VIEW_COLUMNS} from mcp_server where id = $1 and organization_id = $2`,
    [serverId, organizationId],
  );
  return rows[0];
}

export async function selectEnabledMcpServerRows(db: Queryable, organizationId: string, repositoryId: string): Promise<Row[]> {
  const { rows } = await db.query(
    `select ${VIEW_COLUMNS} from mcp_server
      where organization_id = $1 and enabled and (repository_id is null or repository_id = $2)
      order by name asc`,
    [organizationId, repositoryId],
  );
  return rows;
}

export async function updateMcpServerEnabledRow(
  db: Queryable,
  organizationId: string,
  serverId: string,
  enabled: boolean,
): Promise<Row | undefined> {
  const { rows } = await db.query(
    `update mcp_server set enabled = $3, updated_at = now()
      where id = $1 and organization_id = $2 returning ${VIEW_COLUMNS}`,
    [serverId, organizationId, enabled],
  );
  return rows[0];
}

export async function updateMcpServerCredentialRow(
  db: Queryable,
  organizationId: string,
  serverId: string,
  credential: SealedMcpCredential,
): Promise<Row | undefined> {
  const { rows } = await db.query(
    `update mcp_server set auth_header = $3, sealed_value = $4, keypair_id = $5, last4 = $6, updated_at = now()
      where id = $1 and organization_id = $2 returning ${VIEW_COLUMNS}`,
    [serverId, organizationId, credential.header, credential.sealed, credential.keypairId, credential.last4],
  );
  return rows[0];
}

export async function deleteMcpServerRow(db: Queryable, organizationId: string, serverId: string): Promise<Row | undefined> {
  const { rows } = await db.query(
    `delete from mcp_server where id = $1 and organization_id = $2 returning ${VIEW_COLUMNS}`,
    [serverId, organizationId],
  );
  return rows[0];
}

export async function selectSealedMcpValue(db: Queryable, organizationId: string, serverId: string): Promise<string | null> {
  const { rows } = await db.query(
    "select sealed_value from mcp_server where id = $1 and organization_id = $2 and enabled",
    [serverId, organizationId],
  );
  return (rows[0]?.["sealed_value"] as string | null | undefined) ?? null;
}

export async function selectRunMcpServers(
  db: Queryable,
  engineeringRunId: string,
): Promise<{ servers: unknown; organizationId: string; repositoryId: string } | null> {
  const { rows } = await db.query(
    `select r.mcp_servers, t.organization_id, t.repository_id
       from engineering_run r join engineering_task t on t.id = r.task_id
      where r.id = $1`,
    [engineeringRunId],
  );
  const row = rows[0];
  return row
    ? { servers: row["mcp_servers"], organizationId: row["organization_id"] as string, repositoryId: row["repository_id"] as string }
    : null;
}

export async function freezeRunMcpServersRow(db: Queryable, engineeringRunId: string, servers: string): Promise<void> {
  await db.query(
    "update engineering_run set mcp_servers = $2::jsonb where id = $1 and mcp_servers is null",
    [engineeringRunId, servers],
  );
}
