export interface LineNote {
  id: string;
  path: string;
  line: number | null;
  body: string;
}

export const MAX_LINE_NOTES = 50;

export function lineNotesOpen(state: string, hasPullRequest: boolean): boolean {
  return state === "WAITING_FOR_HUMAN" && hasPullRequest;
}

export function noteLocation(note: Pick<LineNote, "path" | "line">): string {
  return note.line === null ? note.path : `${note.path}:${note.line}`;
}

export function notesForFix(notes: readonly LineNote[]): Array<{ path: string; line: number | null; body: string }> {
  return notes
    .filter((note) => note.body.trim() !== "")
    .slice(0, MAX_LINE_NOTES)
    .map((note) => ({ path: note.path, line: note.line, body: note.body.trim() }));
}

export function storageKey(runId: string): string {
  return `windkeel:line-notes:${runId}`;
}

export function readStoredNotes(raw: string | null): LineNote[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (n): n is LineNote =>
          typeof n === "object" && n !== null && typeof n.id === "string" && typeof n.path === "string" && typeof n.body === "string" && (n.line === null || Number.isInteger(n.line)),
      )
      .slice(0, MAX_LINE_NOTES);
  } catch {
    return [];
  }
}
