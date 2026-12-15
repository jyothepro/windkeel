"use client";

import { useState, useTransition } from "react";
import { guide } from "../app/(console)/runs/[id]/actions.ts";
import type { PatchLine } from "../lib/patch.ts";

export function CommentableRow({
  runId,
  path,
  candidateSha,
  line,
  className,
}: {
  runId: string;
  path: string;
  candidateSha: string;
  line: PatchLine;
  className: string | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const lineNumber = line.newNumber;

  const send = () => {
    const message = text.trim();
    if (!message || pending || lineNumber === null) return;
    start(async () => {
      const res = await guide(runId, message, { path, line: lineNumber, excerpt: line.text, candidateSha });
      if (res.ok) {
        setText("");
        setOpen(false);
        setNote({ ok: true, text: `Comment on line ${lineNumber} queued for the maker's next turn.` });
      } else {
        setNote({ ok: false, text: res.message });
      }
    });
  };

  return (
    <>
      <tr className={className} data-line={lineNumber ?? undefined}>
        <td className="console-diff__gutter">
          {lineNumber !== null ? (
            <button
              type="button"
              className="console-diff__comment-button"
              aria-label={`Comment on ${path} line ${lineNumber}`}
              aria-expanded={open}
              onClick={() => {
                setOpen((v) => !v);
                setNote(null);
              }}
            >
              +
            </button>
          ) : null}
        </td>
        <td className="oq-diff__num">{line.oldNumber ?? ""}</td>
        <td className="oq-diff__num">{line.newNumber ?? ""}</td>
        <td className="oq-diff__code">{line.text}</td>
      </tr>
      {open ? (
        <tr className="console-diff__comment-row">
          <td colSpan={4}>
            <form
              className="console-diff__comment"
              aria-label={`Comment on ${path} line ${lineNumber}`}
              onSubmit={(e) => {
                e.preventDefault();
                send();
              }}
            >
              <textarea
                className="oq-input console-diff__comment-input"
                rows={2}
                autoFocus
                placeholder={`Tell the maker about ${path}:${lineNumber}…`}
                value={text}
                onChange={(e) => setText(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                    e.preventDefault();
                    send();
                  }
                  if (e.key === "Escape") setOpen(false);
                }}
              />
              <div className="console-diff__comment-actions">
                <button type="button" className="oq-button oq-button--ghost oq-button--sm" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button type="submit" className="oq-button oq-button--primary oq-button--sm" aria-busy={pending} disabled={pending || !text.trim()}>
                  Comment
                </button>
              </div>
              {note && !note.ok ? (
                <p className="console-guidance-rule" role="alert">
                  {note.text}
                </p>
              ) : null}
            </form>
          </td>
        </tr>
      ) : note?.ok ? (
        <tr className="console-diff__comment-row">
          <td colSpan={4}>
            <p className="console-guidance-rule" role="status" data-comment-queued>
              {note.text}
            </p>
          </td>
        </tr>
      ) : null}
    </>
  );
}
