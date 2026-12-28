export const site = {
  name: "Windkeel",
  url: "https://windkeel.dev",
  appUrl: process.env.NEXT_PUBLIC_APP_URL ?? "https://app.windkeel.dev",
  docsUrl: "https://app.windkeel.dev/docs",
  githubUrl: "https://github.com/jyothepro/windkeel",
  statusUrl: "TODO",
  contactEmail: "TODO",
  description:
    "Windkeel is a software factory for your repo. Hand it a task: one agent builds it in a cloud sandbox, a second agent from another vendor checks it, and a draft pull request lands with the proof attached.",
} as const;

export function isTodo(value: string): boolean {
  return value === "TODO";
}

export function linkOrTodo(value: string): string | null {
  return isTodo(value) ? null : value;
}
