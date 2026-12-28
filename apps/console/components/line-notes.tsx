"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useState, useTransition, type ReactNode } from "react";
import { fixReview } from "../app/(console)/runs/[id]/actions.ts";
import {
  MAX_LINE_NOTES,
  noteLocation,
  notesForFix,
  readStoredNotes,
  storageKey,
  type LineNote,
} from "../lib/line-notes.ts";

interface NotesState {
  notes: LineNote[];
  add(path: string, line: number | null): void;
}

const NotesContext = createContext<NotesState | null>(null);

export function LineNotesProvider({ runId, children }: { runId: string; children: ReactNode }) {
  const router = useRouter();
  const [notes, setNotes] = useState<LineNote[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    setNotes(readStoredNotes(window.localStorage.getItem(storageKey(runId))));
  }, [runId]);

  const save = (next: LineNote[]) => {
    setNotes(next);
    window.localStorage.setItem(storageKey(runId), JSON.stringify(next));
  };

  const state: NotesState = {
    notes,
    add(path, line) {
      if (notes.length >= MAX_LINE_NOTES) return;
      save([...notes, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, path, line, body: "" }]);
    },
  };

  const send = () =>
    start(async () => {
      const result = await fixReview(runId, "", notesForFix(notes));
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      save([]);
      setMessage("Sent. A follow-up run is fixing them.");
      if (result.runId) router.push(`/runs/${result.runId}`);
      else router.refresh();
    });

  const filled = notes.filter((n) => n.body.trim() !== "").length;

  return (
    <NotesContext.Provider value={state}>
      {notes.length > 0 ? (
        <section className="console-line-notes oq-stack" aria-label="Notes on the diff" style={{ ["--gap" as string]: "var(--space-2)" }} data-line-notes>
          {notes.map((note) => (
            <div key={note.id} className="console-line-notes__item">
              <label className="oq-field__label" htmlFor={`note-${note.id}`}>
                <span className="oq-mono">{noteLocation(note)}</span>
              </label>
              <textarea
                id={`note-${note.id}`}
                className="oq-input"
                rows={2}
                maxLength={4000}
                value={note.body}
                placeholder="What should change here?"
                onChange={(e) => save(notes.map((n) => (n.id === note.id ? { ...n, body: e.target.value } : n)))}
              />
              <button type="button" className="oq-button oq-button--ghost" onClick={() => save(notes.filter((n) => n.id !== note.id))}>
                Remove
              </button>
            </div>
          ))}
          <div className="console-actions">
            <button type="button" className="oq-button oq-button--primary" disabled={pending || filled === 0} onClick={send}>
              Fix {filled} {filled === 1 ? "note" : "notes"}
            </button>
            <span className="console-meta">Starts a follow-up run that pushes to the same pull request once verified.</span>
          </div>
        </section>
      ) : null}
      {message ? (
        <p className="console-guidance-rule" role="status">
          {message}
        </p>
      ) : null}
      {children}
    </NotesContext.Provider>
  );
}

export function NoteButton({ path, line }: { path: string; line: number | null }) {
  const state = useContext(NotesContext);
  if (!state) return null;
  return (
    <button
      type="button"
      className="console-line-notes__add"
      aria-label={`Add a note on ${line === null ? path : `${path} line ${line}`}`}
      title="Add a note for the agent"
      onClick={() => state.add(path, line)}
    >
      +
    </button>
  );
}
