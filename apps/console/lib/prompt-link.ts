export const PROMPT_LINK_MAX = { change: 8000, title: 200, link: 500 } as const;

export type RiskChoice = "low" | "medium" | "high";

export interface PromptPrefill {
  change: string;
  title: string;
  link: string;
  repositoryId: string | null;
  riskLevel: RiskChoice;
  playbook: string;
  notes: string[];
}

type Params = Record<string, string | string[] | undefined>;

const RISK_ALIASES: Record<string, RiskChoice> = {
  low: "low",
  routine: "low",
  medium: "medium",
  standard: "medium",
  high: "high",
  sensitive: "high",
};

export function readPromptLink(
  params: Params,
  repositories: ReadonlyArray<{ id: string; fullName: string }>,
  playbookSlugs: readonly string[] = [],
): PromptPrefill {
  const notes: string[] = [];
  const change = clip(first(params, "change") ?? first(params, "description") ?? first(params, "prompt") ?? "", PROMPT_LINK_MAX.change, "The description", notes);
  const title = clip(first(params, "title") ?? "", PROMPT_LINK_MAX.title, "The name", notes);
  const link = clip(first(params, "link") ?? "", PROMPT_LINK_MAX.link, "The related link", notes);

  let repositoryId: string | null = null;
  const repo = first(params, "repository") ?? first(params, "repo");
  if (repo) {
    const wanted = repo.trim().toLowerCase();
    const match = repositories.find((r) => r.id.toLowerCase() === wanted || r.fullName.toLowerCase() === wanted);
    if (match) repositoryId = match.id;
    else notes.push(`The link names a repository this organization can't use (${repo.slice(0, 100)}), so the first one is picked.`);
  }

  let riskLevel: RiskChoice = "medium";
  const risk = first(params, "risk") ?? first(params, "riskLevel");
  if (risk) {
    const known = RISK_ALIASES[risk.trim().toLowerCase()];
    if (known) riskLevel = known;
    else notes.push(`"${risk.slice(0, 40)}" isn't a level Windkeel knows, so Standard is picked.`);
  }

  let playbook = "";
  const wantedPlaybook = first(params, "playbook");
  if (wantedPlaybook) {
    if (playbookSlugs.includes(wantedPlaybook)) playbook = wantedPlaybook;
    else notes.push(`There is no playbook called "${wantedPlaybook.slice(0, 60)}" here, so none is picked.`);
  }

  return { change, title, link, repositoryId, riskLevel, playbook, notes };
}

export function buildPromptLink(
  origin: string,
  input: { change?: string; title?: string; link?: string; repository?: string | null; riskLevel?: string; playbook?: string },
): string {
  const url = new URL("/tasks/new", origin);
  const set = (key: string, value: string | null | undefined) => {
    if (value && value.trim()) url.searchParams.set(key, value);
  };
  set("repository", input.repository);
  set("title", input.title);
  set("change", input.change?.slice(0, PROMPT_LINK_MAX.change));
  set("link", input.link);
  if (input.riskLevel && input.riskLevel !== "medium") set("risk", input.riskLevel);
  set("playbook", input.playbook);
  return url.toString();
}

export function hasPrefill(prefill: PromptPrefill): boolean {
  return Boolean(prefill.change || prefill.title || prefill.link || prefill.repositoryId || prefill.playbook || prefill.riskLevel !== "medium");
}

function first(params: Params, key: string): string | undefined {
  const value = params[key];
  return Array.isArray(value) ? value[0] : value;
}

function clip(value: string, max: number, what: string, notes: string[]): string {
  if (value.length <= max) return value;
  notes.push(`${what} in the link was longer than ${max} characters and was cut.`);
  return value.slice(0, max);
}
