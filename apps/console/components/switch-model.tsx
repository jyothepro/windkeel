"use client";

import { useState, useTransition } from "react";
import { switchModel } from "../app/(console)/runs/[id]/actions.ts";
import type { ModelPicker } from "../lib/model-picker.ts";

export function SwitchModel({ runId, current, picker }: { runId: string; current: string; picker: ModelPicker }) {
  const [maker, setMaker] = useState("");
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null);
  const [pending, start] = useTransition();
  const preset = maker.startsWith("preset:");

  const submit = (form: FormData) => {
    start(async () => {
      const res = await switchModel(runId, form);
      if (res.ok) setMaker("");
      setNote({ ok: res.ok, text: res.ok ? "Queued. The new model takes over when the current turn ends." : res.message });
    });
  };

  return (
    <details className="console-disclosure" data-panel="switch-model">
      <summary>
        <span className="console-disclosure__title">Switch model</span>
        <span className="console-meta">now {current}</span>
      </summary>
      <form action={submit} className="oq-stack">
        <div className="console-composer-form__row">
          <div className="oq-field">
            <label className="oq-field__label" htmlFor={`switch-maker-${runId}`}>
              Continue with
            </label>
            <select id={`switch-maker-${runId}`} name="maker" className="oq-input" value={maker} onChange={(e) => setMaker(e.target.value)} required>
              <option value="" disabled>
                Choose a model…
              </option>
              {picker.presets.length ? (
                <optgroup label="Presets">
                  {picker.presets.map((p) => (
                    <option key={p.id} value={`preset:${p.id}`} disabled={p.disabledReason !== null} title={p.disabledReason ?? undefined}>
                      {p.label}
                    </option>
                  ))}
                </optgroup>
              ) : null}
              <optgroup label="Models">
                {picker.makers.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </optgroup>
            </select>
          </div>
          {preset ? null : (
            <div className="oq-field">
              <label className="oq-field__label" htmlFor={`switch-checker-${runId}`}>
                Checker
              </label>
              <select id={`switch-checker-${runId}`} name="checker" className="oq-input" defaultValue="">
                <option value="">Keep this run's checker</option>
                {picker.checkers.map((o) => (
                  <option key={o.key} value={o.key}>
                    {o.label}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>
        <p className="oq-field__hint" style={{ margin: 0 }}>
          The current model finishes its turn and its work is kept. The checker must come from a different vendor than every model that worked on this run.
        </p>
        {note ? (
          <p className={note.ok ? "console-meta" : "oq-field__error"} role={note.ok ? "status" : "alert"} style={{ margin: 0 }}>
            {note.text}
          </p>
        ) : null}
        <div>
          <button type="submit" className="oq-button oq-button--sm" aria-busy={pending} disabled={pending || !maker}>
            Switch model
          </button>
        </div>
      </form>
    </details>
  );
}
