import { pullRequestDiffUrl } from "@windkeel/api-contract";
import { parsePatch, type PatchFile } from "../lib/patch.ts";
import { CommentableRow } from "./diff-comment.tsx";
import { shortSha } from "../lib/format.ts";
import type { RunDiff } from "../lib/types.ts";
import { LineNotesProvider, NoteButton } from "./line-notes.tsx";

const OPEN_UNDER_LINES = 400;
const RENDER_LINES = 3000;

export function DiffView({
  diff,
  pullRequestUrl,
  candidateLabel,
  commentRunId,
  fixRunId,
}: {
  diff: RunDiff;
  pullRequestUrl: string | null;
  candidateLabel?: string;
  commentRunId?: string;
  fixRunId?: string;
}) {
  const files = parsePatch(diff.patch);
  const additions = files.reduce((n, f) => n + f.additions, 0);
  const deletions = files.reduce((n, f) => n + f.deletions, 0);
  const cycles = diff.candidates.length;

  return (
    <div className="oq-stack console-diff" style={{ ["--gap" as string]: "var(--space-3)" }}>
      <p className="console-facts">
        {files.length} {files.length === 1 ? "file" : "files"} changed · <span className="console-diff__add">+{additions}</span>{" "}
        <span className="console-diff__remove">−{deletions}</span> · candidate <span className="oq-mono">{shortSha(diff.candidateSha)}</span>
        {candidateLabel ? ` · ${candidateLabel}` : cycles > 1 ? ` · the newest of ${cycles} candidates` : ""}
        {pullRequestUrl ? (
          <>
            {" "}
            · <a href={pullRequestDiffUrl(pullRequestUrl)}>on the pull request</a>
          </>
        ) : null}
      </p>
      {commentRunId ? (
        <p className="console-guidance-rule" data-diff-commentable>
          Press + beside a line to leave the maker a comment on it. It arrives at the next turn, like any guidance.
        </p>
      ) : null}
      {fixRunId ? (
        <p className="console-guidance-rule" data-diff-notable>
          Press + beside a line to note a change. Your notes start one follow-up run on the same pull request.
        </p>
      ) : null}
      {diff.truncated ? (
        <p className="console-guidance-rule">The stored patch hit its 2MB limit and is incomplete. The branch has the whole change.</p>
      ) : null}
      {files.length > 0 ? (
        fixRunId ? (
          <LineNotesProvider runId={fixRunId}>
            {files.map((f) => (
              <FileDiff key={f.path} file={f} comment={null} />
            ))}
          </LineNotesProvider>
        ) : (
          files.map((f) => <FileDiff key={f.path} file={f} comment={commentRunId ? { runId: commentRunId, candidateSha: diff.candidateSha } : null} />)
        )
      ) : diff.patch.trim() ? (
        <pre className="oq-terminal console-diff__raw">{diff.patch}</pre>
      ) : (
        <p className="oq-muted">The stored patch is empty.</p>
      )}
    </div>
  );
}

function FileDiff({ file, comment }: { file: PatchFile; comment: { runId: string; candidateSha: string } | null }) {
  const lines = file.hunks.reduce((n, h) => n + h.lines.length + 1, 0);
  let budget = RENDER_LINES;
  return (
    <details className="oq-diff console-diff__file" open={lines <= OPEN_UNDER_LINES || undefined}>
      <summary className="oq-diff__header">
        <span className="oq-diff__path" title={file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}>
          {file.oldPath ? `${file.oldPath} → ${file.path}` : file.path}
        </span>
        {file.status === "added" || file.status === "deleted" ? <span className="console-meta">{file.status}</span> : null}
        <span className="oq-diff__stat-add">+{file.additions}</span>
        <span className="oq-diff__stat-remove">−{file.deletions}</span>
      </summary>
      {file.binary ? (
        <p className="console-diff__note">Binary file, not shown.</p>
      ) : (
        <div className="oq-diff__body">
          <table className="oq-diff__table">
            <tbody>
              {file.hunks.map((hunk, h) => {
                if (budget <= 0) return null;
                const shown = hunk.lines.slice(0, budget);
                budget -= shown.length + 1;
                return [
                  <tr key={`h${h}`} className="oq-diff__row--hunk">
                    <td colSpan={comment ? 4 : 3}>{hunk.header}</td>
                  </tr>,
                  ...shown.map((line, i) => comment ? (
                    <CommentableRow
                      key={`h${h}l${i}`}
                      runId={comment.runId}
                      path={file.path}
                      candidateSha={comment.candidateSha}
                      line={line}
                      className={line.kind === "add" ? "oq-diff__row--add" : line.kind === "remove" ? "oq-diff__row--remove" : undefined}
                    />
                  ) : (
                    <tr key={`h${h}l${i}`} className={line.kind === "add" ? "oq-diff__row--add" : line.kind === "remove" ? "oq-diff__row--remove" : undefined}>
                      <td className="oq-diff__num">{line.oldNumber ?? ""}</td>
                      <td className="oq-diff__num">
                        {line.newNumber ?? ""}
                        {line.newNumber !== null ? <NoteButton path={file.path} line={line.newNumber} /> : null}
                      </td>
                      <td className="oq-diff__code">{line.text}</td>
                    </tr>
                  )),
                ];
              })}
            </tbody>
          </table>
          {budget <= 0 ? <p className="console-diff__note">Long file: the rest is on the branch.</p> : null}
        </div>
      )}
    </details>
  );
}
