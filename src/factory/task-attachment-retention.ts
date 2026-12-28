import type { Pool } from "pg";
import type { EvidenceStorage } from "./evidence-storage.js";
import { rowToAttachment, taskAttachmentPrefix } from "./task-attachments.js";
import {
  deleteUnboundAttachmentRow,
  markAttachmentPruned,
  selectAbandonedAttachmentRows,
  selectExpiredAttachmentRows,
} from "./stores/task-attachment-store.js";

const TASK_ATTACHMENT_RETENTION_DAYS = 30;
const ABANDONED_ATTACHMENT_HOURS = 48;

export interface AttachmentRetentionResult {
  expired: number;
  abandoned: number;
  interrupted: boolean;
}

export async function runAttachmentRetentionSweep(
  pool: Pool,
  storage: EvidenceStorage,
  bucket: string,
  now: Date = new Date(),
  options: { signal?: AbortSignal } = {},
): Promise<AttachmentRetentionResult> {
  const result: AttachmentRetentionResult = { expired: 0, abandoned: 0, interrupted: false };
  for (const row of await selectAbandonedAttachmentRows(pool, now, ABANDONED_ATTACHMENT_HOURS)) {
    if (options.signal?.aborted) return { ...result, interrupted: true };
    const attachment = rowToAttachment(row);
    await storage.deletePackage(bucket, taskAttachmentPrefix(attachment));
    await deleteUnboundAttachmentRow(pool, attachment.id);
    result.abandoned += 1;
  }
  for (const row of await selectExpiredAttachmentRows(pool, now, TASK_ATTACHMENT_RETENTION_DAYS)) {
    if (options.signal?.aborted) return { ...result, interrupted: true };
    const attachment = rowToAttachment(row);
    await storage.deletePackage(bucket, taskAttachmentPrefix(attachment));
    await markAttachmentPruned(pool, attachment.id, now);
    result.expired += 1;
  }
  return result;
}
