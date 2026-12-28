import { Accordion, AccordionHeader, AccordionItem, AccordionPanel, AccordionTrigger } from "@ui-sdk/react/accordion";
import { PlusIcon } from "./icons.tsx";
import { Todo } from "./todo.tsx";

const QUESTIONS: { value: string; question: string; answer: React.ReactNode }[] = [
  {
    value: "agents",
    question: "Which agents does it run?",
    answer: <p>Codex, Claude Code or OpenCode write the code. The verifier always uses a different vendor.</p>,
  },
  {
    value: "merge",
    question: "Does it merge for me?",
    answer: <p>No. You get a draft pull request. You review it and merge as yourself.</p>,
  },
  {
    value: "fails",
    question: "What if verification fails?",
    answer: (
      <p>
        The agent repairs the change and the verifier checks again, within caps on attempts, spend and time.{" "}
        <Todo>confirm what you see when the caps run out</Todo>
      </p>
    ),
  },
  {
    value: "keys",
    question: "Can I use my own model key?",
    answer: <p>Yes. Then you pay for sandbox compute only.</p>,
  },
  {
    value: "source-available",
    question: "Is it open source?",
    answer: (
      <p>
        Source-available under PolyForm Noncommercial 1.0.0. Gate is free for noncommercial use. Cloud is paid.
      </p>
    ),
  },
];

export function Faq() {
  return (
    <Accordion aria-label="Frequently asked questions" className="border-t border-line">
      {QUESTIONS.map((item) => (
        <AccordionItem key={item.value} value={item.value}>
          <AccordionHeader className="m-0">
            <AccordionTrigger>
              {item.question}
              <PlusIcon size={18} />
            </AccordionTrigger>
          </AccordionHeader>
          <AccordionPanel>
            <div className="max-w-2xl pb-5 leading-relaxed text-muted">{item.answer}</div>
          </AccordionPanel>
        </AccordionItem>
      ))}
    </Accordion>
  );
}
