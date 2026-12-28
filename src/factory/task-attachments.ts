import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Queryable } from "./db/transaction.js";
import type { EvidenceStorage } from "./evidence-storage.js";
import type { SandboxHandle } from "../sandbox/provider.js";
import {
  bindAttachmentRows,
  countUnboundAttachments,
  deleteUnboundAttachmentRow,
  insertTaskAttachmentRow,
  selectTaskAttachmentRows,
} from "./stores/task-attachment-store.js";

export const TASK_ATTACHMENT_MAX_BYTES = 4 * 1024 * 1024;
export const TASK_ATTACHMENT_MAX_COUNT = 10;
const TASK_ATTACHMENT_CLAIM_HOURS = 24;
const MAX_UNBOUND_PER_ORGANIZATION = 200;
const NAME_LIMIT = 200;
const OBJECT_FILE = "file";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

class AttachmentError extends Error {
  override readonly name = "AttachmentError";
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

export interface TaskAttachment {
  id: string;
  organizationId: string;
  name: string;
  mediaType: string;
  sha256: string;
  bytes: number;
  createdAt: Date;
  prunedAt: Date | null;
}

export function rowToAttachment(row: Record<string, unknown>): TaskAttachment {
  return {
    id: row["id"] as string,
    organizationId: row["organization_id"] as string,
    name: row["name"] as string,
    mediaType: row["media_type"] as string,
    sha256: row["sha256"] as string,
    bytes: Number(row["bytes"]),
    createdAt: row["created_at"] as Date,
    prunedAt: (row["pruned_at"] as Date | null) ?? null,
  };
}

export function taskAttachmentPrefix(attachment: { organizationId: string; id: string }): string {
  return `task-attachment/${attachment.organizationId}/${attachment.id}`;
}

function attachmentName(raw: string): string {
  const base = raw.split(/[/\\]/).pop() ?? "";
  const cleaned = base.replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "").trim();
  const points = Array.from(cleaned);
  if (points.length <= NAME_LIMIT) return cleaned;
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(cleaned)?.[0] ?? "";
  return points.slice(0, NAME_LIMIT - extension.length).join("") + extension;
}

const SIGNATURES: ReadonlyArray<{ mediaType: string; matches: (bytes: Buffer) => boolean }> = [
  { mediaType: "image/png", matches: (b) => b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  { mediaType: "image/jpeg", matches: (b) => b.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) },
  { mediaType: "image/gif", matches: (b) => /^GIF8[79]a$/.test(b.subarray(0, 6).toString("latin1")) },
  {
    mediaType: "image/webp",
    matches: (b) => b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP",
  },
  { mediaType: "application/pdf", matches: (b) => b.subarray(0, 5).toString("latin1") === "%PDF-" },
];

function sniffMediaType(bytes: Buffer): string {
  const known = SIGNATURES.find((s) => s.matches(bytes));
  if (known) return known.mediaType;
  if (bytes.includes(0)) return "application/octet-stream";
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return "text/plain";
  } catch {
    return "application/octet-stream";
  }
}

export interface AttachmentObjects {
  put(attachment: { organizationId: string; id: string }, bytes: Buffer): Promise<void>;
  read(attachment: { organizationId: string; id: string }): Promise<Buffer>;
}

export function attachmentObjects(storage: EvidenceStorage, bucket: string): AttachmentObjects {
  return {
    async put(attachment, bytes) {
      const local = await mkdtemp(join(tmpdir(), "windkeel-task-attachment-"));
      try {
        await writeFile(join(local, OBJECT_FILE), bytes);
        await storage.putPackage(local, bucket, taskAttachmentPrefix(attachment));
      } finally {
        await rm(local, { recursive: true, force: true });
      }
    },
    read: (attachment) => storage.getPackageFile(bucket, taskAttachmentPrefix(attachment), OBJECT_FILE),
  };
}

export async function uploadTaskAttachment(
  db: Queryable,
  objects: AttachmentObjects,
  upload: { organizationId: string; principalId: string | null; name: string; bytes: Buffer },
): Promise<TaskAttachment> {
  const name = attachmentName(upload.name);
  if (!name) throw new AttachmentError(400, "missing_field", "name is required: the file's name, as a query parameter");
  if (upload.bytes.length === 0) throw new AttachmentError(400, "empty_attachment", `${name} is empty`);
  if (upload.bytes.length > TASK_ATTACHMENT_MAX_BYTES) {
    throw new AttachmentError(413, "attachment_too_large", `${name} is larger than ${TASK_ATTACHMENT_MAX_BYTES / 1024 / 1024} MB`);
  }
  if ((await countUnboundAttachments(db, upload.organizationId)) >= MAX_UNBOUND_PER_ORGANIZATION) {
    throw new AttachmentError(
      429,
      "too_many_pending_attachments",
      `this organization has ${MAX_UNBOUND_PER_ORGANIZATION} uploads that no task has used; they are cleared within two days`,
    );
  }
  const attachment = rowToAttachment(
    await insertTaskAttachmentRow(db, {
      organizationId: upload.organizationId,
      uploadedByPrincipalId: upload.principalId,
      name,
      mediaType: sniffMediaType(upload.bytes),
      sha256: createHash("sha256").update(upload.bytes).digest("hex"),
      bytes: upload.bytes.length,
    }),
  );
  try {
    await objects.put(attachment, upload.bytes);
  } catch (error) {
    await deleteUnboundAttachmentRow(db, attachment.id);
    throw error;
  }
  return attachment;
}

export function parseAttachmentIds(value: unknown): string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || !value.every((id): id is string => typeof id === "string" && UUID.test(id))) {
    throw new AttachmentError(400, "invalid_attachments", "attachments must be a list of ids from POST /v1/tasks/attachments");
  }
  const ids = [...new Set(value.map((id) => id.toLowerCase()))];
  if (ids.length > TASK_ATTACHMENT_MAX_COUNT) {
    throw new AttachmentError(400, "too_many_attachments", `a task takes at most ${TASK_ATTACHMENT_MAX_COUNT} attachments`);
  }
  return ids;
}

export async function bindTaskAttachments(
  tx: Queryable,
  binding: { organizationId: string; taskId: string; ids: readonly string[] },
): Promise<void> {
  if (binding.ids.length === 0) return;
  const bound = await bindAttachmentRows(tx, { ...binding, claimHours: TASK_ATTACHMENT_CLAIM_HOURS });
  if (bound !== binding.ids.length) {
    throw new AttachmentError(
      422,
      "attachment_unavailable",
      "an attachment is unknown here, already belongs to another task, or was uploaded more than a day ago; upload it again",
    );
  }
}

export async function listTaskAttachments(db: Queryable, taskId: string): Promise<TaskAttachment[]> {
  return (await selectTaskAttachmentRows(db, taskId)).map(rowToAttachment);
}

export interface SandboxAttachment {
  name: string;
  mediaType: string;
  bytes: number;
  path: string;
}

export class AttachmentsUnavailableError extends Error {
  override readonly name = "AttachmentsUnavailableError";
}

function sandboxFileName(attachment: TaskAttachment, index: number): string {
  const safe = attachment.name
    .normalize("NFKD")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+/, "")
    .slice(-80);
  return `${index + 1}-${safe || "file"}`;
}

export async function placeTaskAttachments(
  db: Queryable,
  options: { taskId: string; handle: SandboxHandle; storage: { storage: EvidenceStorage; bucket: string } | undefined },
): Promise<SandboxAttachment[]> {
  const attachments = await listTaskAttachments(db, options.taskId);
  if (attachments.length === 0) return [];
  const { handle } = options;
  if (handle.role !== "maker") throw new Error("task attachments are the maker's; a verifier sandbox never gets one");
  if (!options.storage) throw new AttachmentsUnavailableError("the task has attached files and no object store is configured to read them from");
  const expired = attachments.find((a) => a.prunedAt !== null);
  if (expired) {
    throw new AttachmentsUnavailableError(`the attached file ${JSON.stringify(expired.name)} has expired; file the task again with it attached`);
  }

  const objects = attachmentObjects(options.storage.storage, options.storage.bucket);
  const dir = await handle.mkdtemp("windkeel-attachments-");
  const placed: SandboxAttachment[] = [];
  for (const [index, attachment] of attachments.entries()) {
    let bytes: Buffer;
    try {
      bytes = await objects.read(attachment);
    } catch (error) {
      throw new AttachmentsUnavailableError(
        `the attached file ${JSON.stringify(attachment.name)} could not be read: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (createHash("sha256").update(bytes).digest("hex") !== attachment.sha256) {
      throw new AttachmentsUnavailableError(`the attached file ${JSON.stringify(attachment.name)} is not the one that was uploaded`);
    }
    const path = `${dir}/${sandboxFileName(attachment, index)}`;
    await handle.writeFile(path, bytes);
    placed.push({ name: attachment.name, mediaType: attachment.mediaType, bytes: attachment.bytes, path });
  }
  return placed;
}
