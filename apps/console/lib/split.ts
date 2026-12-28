import type { SplitPlan } from "@windkeel/api-contract";

export type SplitChoice = "auto" | "propose" | "never";

export const SPLIT_CHOICES: ReadonlyArray<{ value: SplitChoice; label: string; detail: string }> = [
  { value: "auto", label: "When it's big", detail: "Windkeel proposes sub-tasks only for a large task with independent parts." },
  { value: "propose", label: "Look for a split", detail: "Windkeel looks for independent parts whatever the size. It may still find none." },
  { value: "never", label: "Keep it whole", detail: "One run, one pull request." },
];

export function splitChoice(value: unknown): SplitChoice | null {
  return SPLIT_CHOICES.find((c) => c.value === value)?.value ?? null;
}

export function splitHeadline(split: Pick<SplitPlan, "state" | "slices">): string {
  return split.state === "approved" ? `Split into ${split.slices.length} sub-tasks` : `${split.slices.length} proposed sub-tasks`;
}
