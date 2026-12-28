import { RepeatIcon } from "./icons.tsx";

const STEPS = [
  { label: "Task in", body: "From GitHub, Slack, Linear, Jira, the CLI or a schedule.", agent: null },
  { label: "Plan", body: "The task becomes acceptance criteria. Drafted ones wait for your OK.", agent: null },
  { label: "Build", body: "Codex, Claude Code or OpenCode writes it in a cloud sandbox.", agent: "Agent 1" },
  { label: "Verify", body: "Another vendor checks it in a fresh sandbox. Fails go back for repair.", agent: "Agent 2" },
  { label: "Ship", body: "A draft pull request with the proof attached. You merge.", agent: null },
] as const;

export function HowItWorks() {
  return (
    <div>
      <ol className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
        {STEPS.map((step, index) => (
          <li
            key={step.label}
            className={`rounded-xl border p-5 text-left ${step.agent ? "border-accent-edge bg-accent-soft/40" : "border-line bg-surface"}`}
          >
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex size-7 items-center justify-center rounded-full bg-inverse font-mono text-xs text-on-inverse">
                {index + 1}
              </span>
              {step.agent ? <span className="font-mono text-xs text-accent-ink">{step.agent}</span> : null}
            </div>
            <h3 className="mt-4 text-base font-semibold">{step.label}</h3>
            <p className="mt-1.5 text-sm leading-relaxed text-muted">{step.body}</p>
          </li>
        ))}
      </ol>
      <p className="mt-5 flex items-center justify-center gap-2 text-sm text-muted">
        <RepeatIcon className="flex-none text-accent-ink" />
        It all runs in the cloud, so your laptop can close.
      </p>
    </div>
  );
}
