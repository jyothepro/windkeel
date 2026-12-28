import type { TaskAttachment } from "@windkeel/api-contract";
import { attachmentHref, sizeLabel } from "../lib/attachments.ts";

export function AttachmentList({ taskId, attachments }: { taskId: string; attachments: readonly TaskAttachment[] }) {
  return (
    <section className="console-section" aria-labelledby="attached-files">
      <h3 id="attached-files">Attached files</h3>
      <ul className="console-attach__list">
        {attachments.map((a) => {
          const href = attachmentHref(taskId, a.id);
          return (
            <li key={a.id} className="console-attach__item">
              {a.expired ? (
                <span className="console-attach__name">{a.name}</span>
              ) : (
                <a href={href} target="_blank" rel="noreferrer" className="console-attach__name" title={a.name}>
                  {a.mediaType.startsWith("image/") ? <img className="console-attach__thumb" src={href} alt="" loading="lazy" /> : null} {a.name}
                </a>
              )}
              <span className="console-meta">{a.expired ? "Expired" : sizeLabel(a.bytes)}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
