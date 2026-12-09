import Link from "next/link";
import { usd } from "../lib/format.ts";
import { MARK_LABEL, duration, type ComparedRun } from "../lib/run-compare.ts";
import { stateLabel } from "../lib/run-states.ts";

export function RunComparison({ rows, omitted }: { rows: ComparedRun[]; omitted: number }) {
  return (
    <div className="oq-stack" style={{ ["--gap" as string]: "var(--space-2)" }}>
      <div className="console-compare__scroll">
        <table className="console-compare" aria-label="Runs compared">
          <thead>
            <tr>
              <th scope="col">Run</th>
              <th scope="col">Maker</th>
              <th scope="col">Checker</th>
              <th scope="col">Verdict</th>
              <th scope="col">Criteria</th>
              <th scope="col">Repairs</th>
              <th scope="col">Time</th>
              <th scope="col">Cost</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.runId} data-compare-run={r.runId}>
                <th scope="row">
                  <Link href={`/runs/${r.runId}`}>Run {r.ordinal}</Link>
                  <span className="console-meta">{r.terminal ? "" : ` · ${stateLabel(r.state)}`}</span>
                  {r.marks.length ? (
                    <span className="console-compare__marks">
                      {r.marks.map((m) => (
                        <span key={m} className="oq-badge" data-mark={m}>
                          {MARK_LABEL[m]}
                        </span>
                      ))}
                    </span>
                  ) : null}
                </th>
                <td className="oq-mono">{r.maker}</td>
                <td className="oq-mono">{r.checker ?? "—"}</td>
                <td data-verdict={r.verdict ?? "none"}>{r.verdict ?? (r.terminal ? "none" : "pending")}</td>
                <td>{r.criteria.satisfied === null ? `— of ${r.criteria.total}` : `${r.criteria.satisfied} of ${r.criteria.total}`}</td>
                <td>
                  {r.repairs.taken} of {r.repairs.cap}
                </td>
                <td>{duration(r.durationSeconds)}</td>
                <td>{usd(r.costUsd)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <p className="console-guidance-rule">
        Every run is judged by the same criteria and an independent verifier, so these compare like with like. Use <em>Run again with…</em> on a run to try another
        maker.{omitted > 0 ? ` The ${omitted} oldest ${omitted === 1 ? "run is" : "runs are"} not shown.` : ""}
      </p>
    </div>
  );
}
