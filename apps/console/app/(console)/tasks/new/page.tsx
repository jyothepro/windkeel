import type { Metadata } from "next";
import { listAllRepositories, loadModelPicker, loadPlaybooks, takeoverEnabled } from "../../../../lib/api.ts";
import { pickerOptions } from "../../../../lib/playbooks.ts";
import { readPromptLink } from "../../../../lib/prompt-link.ts";
import { FileTaskForm } from "./form.tsx";

export const metadata: Metadata = { title: "New task" };

export default async function NewTaskPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const [repos, picker, pair, playbooks, params] = await Promise.all([listAllRepositories(), loadModelPicker(), takeoverEnabled(), loadPlaybooks(), searchParams]);
  const options = playbooks ? pickerOptions(playbooks) : null;
  const prefill = readPromptLink(
    params,
    repos.items,
    (options ?? []).map((o) => o.value).filter(Boolean),
  );
  return (
    <main className="console-main">
      <header className="console-header">
        <h1>New task</h1>
      </header>
      <FileTaskForm repositories={repos.items.map((r) => ({ id: r.id, fullName: r.fullName }))} picker={picker} pairMode={pair} playbooks={options} prefill={prefill} />
    </main>
  );
}
