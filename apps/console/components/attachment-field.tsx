"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";
import { pickFiles, sizeLabel } from "../lib/attachments.ts";

interface Upload {
  key: number;
  name: string;
  size: number;
  preview: string | null;
  state: "uploading" | "ready" | "failed";
  id: string | null;
  problem: string | null;
}

async function upload(file: File): Promise<{ id: string } | { problem: string }> {
  try {
    const res = await fetch(`/api/attachments?name=${encodeURIComponent(file.name)}`, {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: file,
    });
    const body = (await res.json().catch(() => ({}))) as { attachment?: { id: string }; error?: string };
    return res.ok && body.attachment ? { id: body.attachment.id } : { problem: body.error ?? "The upload failed." };
  } catch {
    return { problem: "The upload didn't reach Windkeel. Remove it and try again." };
  }
}

export function AttachmentField({ children, onUploading }: { children: ReactNode; onUploading: (busy: boolean) => void }) {
  const [uploads, setUploads] = useState<Upload[]>([]);
  const [problem, setProblem] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const picker = useRef<HTMLInputElement>(null);
  const nextKey = useRef(0);
  const previews = useRef(new Set<string>());

  const busy = uploads.some((u) => u.state === "uploading");
  useEffect(() => onUploading(busy), [busy, onUploading]);

  useEffect(() => {
    const urls = previews.current;
    return () => {
      for (const url of urls) URL.revokeObjectURL(url);
    };
  }, []);

  const add = (files: File[]) => {
    const picked = pickFiles(files, uploads.length);
    setProblem(picked.problem);
    for (const file of picked.accepted) {
      const key = nextKey.current++;
      const preview = /^image\/(png|jpeg|gif|webp)$/.test(file.type) ? URL.createObjectURL(file) : null;
      if (preview) previews.current.add(preview);
      setUploads((now) => [...now, { key, name: file.name, size: file.size, preview, state: "uploading", id: null, problem: null }]);
      void upload(file).then((res) =>
        setUploads((now) =>
          now.map((u) => {
            if (u.key !== key) return u;
            return "id" in res ? { ...u, state: "ready", id: res.id } : { ...u, state: "failed", problem: res.problem };
          }),
        ),
      );
    }
  };

  return (
    <div
      className="oq-field console-attach"
      data-dragging={dragging}
      onPaste={(e) => {
        const files = [...e.clipboardData.files];
        if (files.length === 0) return;
        e.preventDefault();
        add(files);
      }}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(true);
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.types.includes("Files")) return;
        e.preventDefault();
        setDragging(false);
        add([...e.dataTransfer.files]);
      }}
    >
      {children}

      <div className="console-attach__bar">
        <button type="button" className="oq-button oq-button--sm" onClick={() => picker.current?.click()}>
          Attach files
        </button>
        <span className="console-meta">or paste or drop them here, up to 4 MB each</span>
        <input
          ref={picker}
          type="file"
          multiple
          hidden
          aria-label="Attach files"
          onChange={(e) => {
            add([...(e.target.files ?? [])]);
            e.target.value = "";
          }}
        />
      </div>

      {uploads.length ? (
        <>
          <ul className="console-attach__list" aria-label="Attached files">
            {uploads.map((u) => (
              <li key={u.key} className="console-attach__item" data-state={u.state}>
                {u.preview ? <img className="console-attach__thumb" src={u.preview} alt="" /> : null}
                <span className="console-attach__name" title={u.name}>
                  {u.name}
                </span>
                <span className="console-meta" role={u.state === "failed" ? "alert" : undefined}>
                  {u.state === "uploading" ? "Uploading…" : u.state === "failed" ? u.problem : sizeLabel(u.size)}
                </span>
                <button
                  type="button"
                  className="oq-button oq-button--ghost oq-button--sm"
                  aria-label={`Remove ${u.name}`}
                  onClick={() => setUploads((now) => now.filter((other) => other.key !== u.key))}
                >
                  ×
                </button>
                {u.id ? <input type="hidden" name="attachment" value={u.id} /> : null}
              </li>
            ))}
          </ul>
          <p className="oq-field__hint">
            The agent that makes the change sees these files. The independent check only sees what you write, so say in words anything that must be true.
          </p>
        </>
      ) : null}
      {problem ? (
        <p className="oq-field__error" role="alert">
          {problem}
        </p>
      ) : null}
    </div>
  );
}
