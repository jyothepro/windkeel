export const MAX_ATTACHMENTS = 10;
export const MAX_ATTACHMENT_BYTES = 4 * 1024 * 1024;

const ATTACHMENT_ID = /^[0-9a-f-]{36}$/i;

export function attachmentIdsFromForm(form: FormData): string[] {
  return form.getAll("attachment").filter((v): v is string => typeof v === "string" && ATTACHMENT_ID.test(v));
}

export function sizeLabel(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function pickFiles<T extends { name: string; size: number }>(
  files: readonly T[],
  already: number,
): { accepted: T[]; problem: string | null } {
  const accepted: T[] = [];
  const problems: string[] = [];
  for (const file of files) {
    if (file.size === 0) problems.push(`${file.name} is empty.`);
    else if (file.size > MAX_ATTACHMENT_BYTES) problems.push(`${file.name} is over ${sizeLabel(MAX_ATTACHMENT_BYTES)}.`);
    else accepted.push(file);
  }
  const room = Math.max(0, MAX_ATTACHMENTS - already);
  if (accepted.length > room) problems.push(`A task takes up to ${MAX_ATTACHMENTS} files.`);
  return { accepted: accepted.slice(0, room), problem: problems.length ? problems.join(" ") : null };
}

export function attachmentHref(taskId: string, attachmentId: string): string {
  return `/api/tasks/${encodeURIComponent(taskId)}/attachments/${encodeURIComponent(attachmentId)}`;
}
