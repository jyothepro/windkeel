import { taskInOrganization } from "@windkeel/factory/tenancy";
import { listTaskAttachments, uploadTaskAttachment, type TaskAttachment } from "@windkeel/factory/runs";
import type { TaskAttachment as TaskAttachmentView } from "@windkeel/api-contract";
import { notFound, type ApiDeps, type ApiError, type ApiResult, type Query, type Scope } from "./common.js";

const INLINE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

export function attachmentView(attachment: TaskAttachment): TaskAttachmentView {
  return {
    id: attachment.id,
    name: attachment.name,
    mediaType: attachment.mediaType,
    bytes: attachment.bytes,
    uploadedAt: new Date(attachment.createdAt).toISOString(),
    expired: attachment.prunedAt !== null,
  };
}

function attachmentsUnconfigured(): ApiResult {
  return {
    status: 503,
    body: {
      error: "this deployment has no object store configured, so tasks cannot carry attachments",
      code: "storage_unconfigured",
    } satisfies ApiError,
  };
}

export async function uploadAttachment(
  deps: ApiDeps,
  scope: Scope,
  query: Query,
  rawBody: Buffer | string | undefined,
): Promise<ApiResult> {
  if (!deps.attachments) return attachmentsUnconfigured();
  const attachment = await uploadTaskAttachment(deps.pool, deps.attachments, {
    organizationId: scope.organizationId,
    principalId: scope.principalId,
    name: query.get("name") ?? "",
    bytes: Buffer.from(rawBody ?? ""),
  });
  return { status: 201, body: { attachment: attachmentView(attachment) } };
}

export async function taskAttachmentFile(
  deps: ApiDeps,
  scope: Scope,
  taskId: string,
  attachmentId: string,
): Promise<ApiResult> {
  if (!(await taskInOrganization(deps.pool, scope.organizationId, taskId))) return notFound("task");
  const attachment = (await listTaskAttachments(deps.pool, taskId)).find((a) => a.id === attachmentId);
  if (!attachment) return notFound("attachment");
  if (attachment.prunedAt) {
    return { status: 410, body: { error: `${attachment.name} has expired`, code: "attachment_expired" } satisfies ApiError };
  }
  if (!deps.attachments) return attachmentsUnconfigured();
  let bytes: Buffer;
  try {
    bytes = await deps.attachments.read(attachment);
  } catch {
    return notFound("attachment file");
  }
  const inline = INLINE_TYPES.has(attachment.mediaType);
  return {
    status: 200,
    body: bytes,
    headers: {
      "content-type": inline ? attachment.mediaType : "application/octet-stream",
      "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${rfc5987(attachment.name)}`,
      "x-content-type-options": "nosniff",
      "content-security-policy": "default-src 'none'; sandbox",
      "cache-control": "private, max-age=300",
      "content-length": String(bytes.length),
    },
  };
}

function rfc5987(name: string): string {
  return encodeURIComponent(name).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
}
