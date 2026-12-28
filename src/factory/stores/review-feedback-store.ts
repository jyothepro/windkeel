import type { Pool, PoolClient } from "pg";

type Queryable = Pool | PoolClient;

export interface ReviewFeedbackRow {
  id: string;
  repositoryId: string;
  pullNumber: number;
  engineeringRunId: string;
  feedbackKey: string;
  kind: "review" | "review_comment" | "console_note";
  author: string;
  body: string;
  path: string | null;
  line: number | null;
  url: string | null;
  state: string | null;
  addressedByRunId: string | null;
  createdAt: Date;
}

export type NewReviewFeedback = Omit<ReviewFeedbackRow, "id" | "addressedByRunId" | "createdAt">;

function rowToFeedback(row: Record<string, unknown>): ReviewFeedbackRow {
  return {
    id: row["id"] as string,
    repositoryId: row["repository_id"] as string,
    pullNumber: row["pull_number"] as number,
    engineeringRunId: row["engineering_run_id"] as string,
    feedbackKey: row["feedback_key"] as string,
    kind: row["kind"] as ReviewFeedbackRow["kind"],
    author: row["author"] as string,
    body: row["body"] as string,
    path: (row["path"] as string | null) ?? null,
    line: (row["line"] as number | null) ?? null,
    url: (row["url"] as string | null) ?? null,
    state: (row["state"] as string | null) ?? null,
    addressedByRunId: (row["addressed_by_run_id"] as string | null) ?? null,
    createdAt: row["created_at"] as Date,
  };
}

export async function insertReviewFeedbackRow(db: Queryable, input: NewReviewFeedback): Promise<boolean> {
  const { rowCount } = await db.query(
    `insert into review_feedback
       (repository_id, pull_number, engineering_run_id, feedback_key, kind, author, body, path, line, url, state)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
     on conflict (repository_id, pull_number, feedback_key) do nothing`,
    [
      input.repositoryId,
      input.pullNumber,
      input.engineeringRunId,
      input.feedbackKey,
      input.kind,
      input.author,
      input.body,
      input.path,
      input.line,
      input.url,
      input.state,
    ],
  );
  return (rowCount ?? 0) > 0;
}

export async function selectOpenReviewFeedback(
  db: Queryable,
  repositoryId: string,
  pullNumber: number,
): Promise<ReviewFeedbackRow[]> {
  const { rows } = await db.query(
    `select * from review_feedback
      where repository_id = $1 and pull_number = $2 and addressed_by_run_id is null
      order by created_at, id`,
    [repositoryId, pullNumber],
  );
  return rows.map(rowToFeedback);
}

export async function selectReviewFeedbackAddressedBy(db: Queryable, engineeringRunId: string): Promise<ReviewFeedbackRow[]> {
  const { rows } = await db.query(
    "select * from review_feedback where addressed_by_run_id = $1 order by created_at, id",
    [engineeringRunId],
  );
  return rows.map(rowToFeedback);
}

export async function markReviewFeedbackAddressed(db: Queryable, ids: readonly string[], engineeringRunId: string): Promise<void> {
  if (ids.length === 0) return;
  await db.query(
    "update review_feedback set addressed_by_run_id = $2 where id = any($1::uuid[]) and addressed_by_run_id is null",
    [ids, engineeringRunId],
  );
}

export async function selectMakerBaseSha(db: Queryable, engineeringRunId: string): Promise<string | null> {
  const { rows } = await db.query(
    `select base_sha from workspace
      where engineering_run_id = $1 and role = 'maker' and base_sha ~ '^[0-9a-f]{40}$'
      order by (status = 'ready') desc, id
      limit 1`,
    [engineeringRunId],
  );
  return (rows[0]?.["base_sha"] as string | undefined) ?? null;
}
