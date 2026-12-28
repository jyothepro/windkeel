"use client";

import { useRouter } from "next/navigation";
import { createContext, useContext, useEffect, useRef, useState, useTransition, type MouseEvent, type ReactNode } from "react";
import { fixReview, guide } from "../app/(console)/runs/[id]/actions.ts";
import {
  MAX_ELEMENT_MESSAGE,
  MAX_ELEMENT_NOTES,
  elementAt,
  elementName,
  elementNotesKey,
  elementNotesMessage,
  noteFrom,
  readStoredElementNotes,
  type ElementNote,
  type ElementNotesDestination,
} from "../lib/element-notes.ts";
import type { ScreenshotElement, ScreenshotElements } from "../lib/types.ts";

interface PickerState {
  full: boolean;
  add(element: ScreenshotElement, page: string): void;
}

const PickerContext = createContext<PickerState | null>(null);

export function ElementNotesProvider({ runId, destination, children }: { runId: string; destination: ElementNotesDestination; children: ReactNode }) {
  const router = useRouter();
  const [notes, setNotes] = useState<ElementNote[]>([]);
  const [message, setMessage] = useState<string | null>(null);
  const [newest, setNewest] = useState<string | null>(null);
  const [pending, start] = useTransition();

  useEffect(() => {
    setNotes(readStoredElementNotes(window.localStorage.getItem(elementNotesKey(runId))));
  }, [runId]);

  useEffect(() => {
    if (newest) document.getElementById(`element-note-${newest}`)?.focus();
  }, [newest]);

  const save = (next: ElementNote[]) => {
    setNotes(next);
    window.localStorage.setItem(elementNotesKey(runId), JSON.stringify(next));
  };

  const state: PickerState = {
    full: notes.length >= MAX_ELEMENT_NOTES,
    add(element, page) {
      if (notes.length >= MAX_ELEMENT_NOTES) return;
      const id = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      setMessage(null);
      save([...notes, noteFrom(element, page, id)]);
      setNewest(id);
    },
  };

  const filled = notes.filter((n) => n.body.trim() !== "");
  const text = elementNotesMessage(filled);
  const tooLong = text.length > MAX_ELEMENT_MESSAGE;

  const send = () =>
    start(async () => {
      const result = destination === "fix" ? await fixReview(runId, text) : await guide(runId, text);
      if (!result.ok) {
        setMessage(result.message);
        return;
      }
      save(notes.filter((n) => !filled.includes(n)));
      setMessage(destination === "fix" ? "Sent. A follow-up run is making the changes." : "Queued. Windkeel gets it as its next turn, after the current one finishes.");
      if (destination === "fix" && result.runId) router.push(`/runs/${result.runId}`);
      else router.refresh();
    });

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setMessage("Copied.");
    } catch {
      setMessage("The browser refused to copy.");
    }
  };

  const count = `${filled.length} ${filled.length === 1 ? "note" : "notes"}`;

  return (
    <PickerContext.Provider value={state}>
      {notes.length > 0 ? (
        <section className="console-element-notes oq-stack" aria-label="Notes on page elements" style={{ ["--gap" as string]: "var(--space-3)" }} data-element-notes>
          {notes.map((note) => (
            <div key={note.id} className="console-element-notes__item">
              <label className="oq-field__label" htmlFor={`element-note-${note.id}`}>
                {elementName(note)}
              </label>
              <span className="console-meta oq-mono">{note.component ? `${note.component} · ${note.selector}` : note.selector}</span>
              <textarea
                id={`element-note-${note.id}`}
                className="oq-input"
                rows={2}
                maxLength={2000}
                value={note.body}
                placeholder="What should change here?"
                onChange={(e) => save(notes.map((n) => (n.id === note.id ? { ...n, body: e.target.value } : n)))}
              />
              <button type="button" className="oq-button oq-button--ghost oq-button--sm" onClick={() => save(notes.filter((n) => n.id !== note.id))}>
                Remove
              </button>
            </div>
          ))}
          <div className="console-actions">
            {destination ? (
              <button type="button" className="oq-button oq-button--primary" aria-busy={pending} disabled={pending || filled.length === 0 || tooLong} onClick={send}>
                {destination === "fix" ? `Fix ${count}` : `Send ${count} to the agent`}
              </button>
            ) : null}
            <button type="button" className="oq-button" disabled={filled.length === 0} onClick={() => void copy()}>
              Copy
            </button>
          </div>
          <p className="console-guidance-rule">
            {tooLong
              ? "These notes are too long to send together. Shorten or remove some."
              : destination === "fix"
                ? "Starts a follow-up run that pushes to the same pull request once verified."
                : destination === "guide"
                  ? "Delivered together at the agent's next turn. The criteria don't change."
                  : "No agent is listening on this run, so these can only be copied."}
          </p>
        </section>
      ) : null}
      {message ? (
        <p className="console-guidance-rule" role="status">
          {message}
        </p>
      ) : null}
      {children}
    </PickerContext.Provider>
  );
}

export function PickElement({ src, name, page }: { src: string; name: string; page: string }) {
  const picker = useContext(PickerContext);
  const dialog = useRef<HTMLDialogElement>(null);
  const [map, setMap] = useState<ScreenshotElements | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [hovered, setHovered] = useState<ScreenshotElement | null>(null);
  const [loading, setLoading] = useState(false);
  if (!picker) return null;

  const open = async () => {
    setProblem(null);
    setHovered(null);
    let found = map;
    if (!found) {
      setLoading(true);
      try {
        const response = await fetch(`${src}/elements`);
        const body = (await response.json()) as ScreenshotElements & { error?: string };
        if (response.ok) found = body;
        else setProblem(body.error ?? "The page's elements could not be read.");
      } catch {
        setProblem("The page's elements could not be read. Try again in a moment.");
      } finally {
        setLoading(false);
      }
    }
    if (!found) return;
    setMap(found);
    dialog.current?.showModal();
  };

  const under = (e: MouseEvent<HTMLDivElement>): ScreenshotElement | null => {
    if (!map) return null;
    const box = e.currentTarget.getBoundingClientRect();
    return elementAt(map.elements, ((e.clientX - box.left) / box.width) * map.width, ((e.clientY - box.top) / box.height) * map.height);
  };

  const pick = (element: ScreenshotElement | null) => {
    if (!element) return;
    dialog.current?.close();
    picker.add(element, page);
  };

  const percent = (value: number, whole: number) => `${(value / whole) * 100}%`;

  return (
    <>
      <button type="button" className="oq-button oq-button--sm" aria-busy={loading} disabled={loading || picker.full} onClick={() => void open()} data-pick-element>
        Pick an element
      </button>
      {problem ? (
        <p className="console-meta console-shot__title" role="status">
          {problem}
        </p>
      ) : null}
      <dialog ref={dialog} className="oq-dialog console-picker" aria-label={`Pick an element on ${name}`}>
        {map ? (
          <>
            <div className="oq-dialog__header">
              <h2 className="oq-dialog__title">Pick an element</h2>
            </div>
            <div className="oq-dialog__body oq-stack" style={{ ["--gap" as string]: "var(--space-3)" }}>
              <p className="console-picker__name oq-mono" data-picker-name>
                {hovered ? `${elementName(hovered)} · ${hovered.selector}` : "Click what you want changed."}
              </p>
              <div className="console-picker__stage">
                <div
                  className="console-picker__page"
                  onMouseMove={(e) => setHovered(under(e))}
                  onMouseLeave={() => setHovered(null)}
                  onClick={(e) => pick(under(e))}
                  data-picker-page
                >
                  <img src={src} alt={`Maker screenshot: ${name}`} draggable={false} />
                  {hovered ? (
                    <div
                      className="console-picker__box"
                      style={{
                        left: percent(hovered.x, map.width),
                        top: percent(hovered.y, map.height),
                        width: percent(hovered.width, map.width),
                        height: percent(hovered.height, map.height),
                      }}
                    />
                  ) : null}
                </div>
              </div>
              {map.truncated ? <p className="console-meta">This page has more elements than were recorded, so some near the end can&rsquo;t be picked.</p> : null}
            </div>
            <form
              className="oq-dialog__footer"
              onSubmit={(e) => {
                e.preventDefault();
                const chosen = new FormData(e.currentTarget).get("element");
                pick(chosen ? (map.elements[Number(chosen)] ?? null) : null);
              }}
            >
              <select
                name="element"
                className="oq-input"
                aria-label="Or choose from a list"
                defaultValue=""
                onChange={(e) => setHovered(e.target.value ? (map.elements[Number(e.target.value)] ?? null) : null)}
              >
                <option value="">Or choose from a list…</option>
                {map.elements.map((el, i) => (
                  <option key={i} value={i}>
                    {elementName(el)}
                  </option>
                ))}
              </select>
              <button type="submit" className="oq-button">
                Use this
              </button>
              <button type="button" className="oq-button oq-button--ghost" onClick={() => dialog.current?.close()}>
                Cancel
              </button>
            </form>
          </>
        ) : null}
      </dialog>
    </>
  );
}
