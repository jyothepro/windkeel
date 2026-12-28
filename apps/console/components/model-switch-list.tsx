import { time } from "../lib/format.ts";
import { switchText, type ModelSwitch } from "../lib/models.ts";

export function ModelSwitchList({ switches }: { switches: ModelSwitch[] }) {
  return (
    <ul className="console-list" aria-label="Model switches">
      {switches.map((s) => (
        <li key={s.id} className="console-list__static">
          <span className="console-list__main">
            <span className="console-list__title">{s.from ? `${s.from} to ${s.to}` : `To ${s.to}`}</span>
            <span className="console-list__next" data-switch={s.state} style={{ whiteSpace: "normal" }}>
              {switchText(s)}
            </span>
          </span>
          <span className="console-list__meta">
            <span>{s.actor}</span>
            <span>{time(s.appliedAt ?? s.requestedAt)}</span>
          </span>
        </li>
      ))}
    </ul>
  );
}
