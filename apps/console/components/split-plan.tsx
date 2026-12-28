import type { SplitPlan } from "@windkeel/api-contract";
import Link from "next/link";
import { usd } from "../lib/batches.ts";
import { time } from "../lib/format.ts";
import { splitHeadline } from "../lib/split.ts";
import { OwnedPaths } from "./owned-paths.tsx";

export function SplitPlanView({ split }: { split: SplitPlan }) {
  return (
    <section className="console-section" aria-labelledby="split-plan" data-split={split.state}>
      <div>
        <h2 id="split-plan" className="console-checklist__headline">
          {splitHeadline(split)}
        </h2>
        <p className="console-meta console-checklist__provenance">
          Proposed by {split.generatedBy}
          {split.approvedBy ? `, approved by ${split.approvedBy} ${time(split.approvedAt)}` : ", not yet approved"} · at most{" "}
          {usd(split.sliceSpendCapUsd)} each, {usd(split.totalSpendCapUsd)} in total
        </p>
      </div>
      {split.reason ? <p className="console-facts">{split.reason}</p> : null}
      {split.batchId ? (
        <p className="console-facts">
          <Link href={`/batches/${split.batchId}`}>Follow the sub-tasks</Link>
        </p>
      ) : null}
      {split.slices.map((slice, i) => (
        <details key={i} className="console-disclosure" open data-split-slice={i}>
          <summary>
            <span className="console-disclosure__title">
              {i + 1}. {slice.title}
            </span>
          </summary>
          <div className="oq-stack" style={{ ["--gap" as string]: "var(--space-3)", paddingTop: "var(--space-3)" }}>
            <p style={{ margin: 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{slice.description}</p>
            <OwnedPaths paths={slice.ownedPaths} />
            <ul style={{ margin: 0 }}>
              {slice.criteria.map((text) => (
                <li key={text}>{text}</li>
              ))}
            </ul>
          </div>
        </details>
      ))}
      <p className="console-meta" style={{ margin: 0 }}>
        {split.criteriaWrittenByModel
          ? "The task stated no criteria, so the model wrote these. Approving the split approves them."
          : "The criteria are the author's own words."}{" "}
        Each sub-task is verified on its own, and verification fails a change outside the paths it owns.
      </p>
    </section>
  );
}
