import type { Metadata } from "next";
import { CodeBlock } from "../components/code-block.tsx";
import { Faq } from "../components/faq.tsx";
import { GateTabs } from "../components/gate-tabs.tsx";
import { HeroIllustration } from "../components/hero-illustration.tsx";
import { HowItWorks } from "../components/how-it-works.tsx";
import { JsonLd } from "../components/json-ld.tsx";
import { ArrowRightIcon, CheckIcon } from "../components/icons.tsx";
import { PricingPlans } from "../components/pricing.tsx";
import { VERIFY_PACKAGE_SNIPPET } from "../components/snippets.ts";

export const metadata: Metadata = {
  alternates: { canonical: "/" },
};

const SCALE = [
  { title: "One task", body: "Label an issue, mention it in Slack, or run one command." },
  { title: "A batch", body: "Fan one change out across many repositories. Each run is verified on its own." },
  { title: "A schedule", body: "Dependency upgrades every Monday. Repair the flakiest test every night." },
] as const;

const PACKAGE_CONTENTS = [
  "Every check and what it found",
  "Each acceptance criterion, mapped to evidence",
  "Which agent and model wrote the change",
  "Skipped checks, with the reason",
] as const;

export default function HomePage() {
  return (
    <>
      <JsonLd />
      <section aria-labelledby="hero-title" className="relative overflow-hidden">
        <div className="container-page relative pb-20 pt-16 text-center md:pt-24 lg:pb-28">
          <p className="eyebrow">A software factory for your repo</p>
          <h1
            id="hero-title"
            className="mx-auto mt-5 max-w-4xl text-[clamp(2.5rem,1.4rem+4.6vw,4.5rem)] font-semibold leading-[1.02] tracking-[-0.04em] text-balance"
          >
            <span className="block">Windkeel.</span> A staff engineer for every engineer.
          </h1>
          <p className="mx-auto mt-6 max-w-xl text-lg leading-relaxed text-muted text-pretty">
            Hand it a task. One agent builds it, a second agent checks it, and a draft pull request lands ready for you to merge.
          </p>
          <div className="mt-9 flex flex-col items-center justify-center gap-4 sm:flex-row">
            <a href="/request-access" className="btn btn-primary">
              Request access
              <ArrowRightIcon />
            </a>
            <a href="#how-it-works" className="text-sm font-medium text-fg underline-offset-4 hover:underline">
              See how it works
            </a>
          </div>
          <p className="mt-4 text-sm text-muted">Invite-only for now.</p>
          <div id="how-it-works" className="mt-16 scroll-mt-24">
            <h2 className="sr-only">How it works</h2>
            <HowItWorks />
          </div>
        </div>
      </section>

      <section id="scale" aria-labelledby="scale-title" className="section">
        <div className="container-page">
          <p className="eyebrow">Scale</p>
          <h2 id="scale-title" className="section-title mt-3">
            Run the backlog, not one ticket.
          </h2>
          <ul className="mt-10 grid gap-8 md:grid-cols-3 md:gap-10">
            {SCALE.map((item) => (
              <li key={item.title} className="border-t border-line pt-5">
                <h3 className="text-lg font-semibold">{item.title}</h3>
                <p className="mt-1 text-muted">{item.body}</p>
              </li>
            ))}
          </ul>
        </div>
      </section>

      <section id="evidence" aria-labelledby="evidence-title" className="section">
        <div className="container-page grid items-center gap-12 lg:grid-cols-2 lg:gap-16 [&>*]:min-w-0">
          <div>
            <p className="eyebrow">The evidence package</p>
            <h2 id="evidence-title" className="section-title mt-3">
              Every pull request ships with proof.
            </h2>
            <p className="section-lead">Sealed with Sigstore. Re-check it without us.</p>
            <ul className="mt-8 grid gap-3 text-[0.9375rem]">
              {PACKAGE_CONTENTS.map((item) => (
                <li key={item} className="flex gap-3">
                  <CheckIcon className="mt-1 flex-none text-accent-ink" />
                  <span>{item}</span>
                </li>
              ))}
            </ul>
            <div className="mt-6">
              <CodeBlock
                code={VERIFY_PACKAGE_SNIPPET}
                label="Command to re-check an evidence package"
                copyLabel="Copy the verify-package command"
              />
            </div>
          </div>
          <HeroIllustration />
        </div>
      </section>

      <section id="gate" aria-labelledby="gate-title" className="section">
        <div className="container-page grid items-center gap-12 lg:grid-cols-2 lg:gap-16 [&>*]:min-w-0">
          <div>
            <p className="eyebrow">Windkeel Gate</p>
            <h2 id="gate-title" className="section-title mt-3">
              Already have agents? Run the verifier in CI.
            </h2>
            <p className="section-lead">The same verifier as a GitHub Action or CLI. Free for noncommercial use.</p>
          </div>
          <GateTabs />
        </div>
      </section>

      <section id="pricing" aria-labelledby="pricing-title" className="section">
        <div className="container-page">
          <p className="eyebrow">Pricing</p>
          <h2 id="pricing-title" className="section-title mt-3">
            Pay for compute. AI at cost.
          </h2>
          <p className="section-lead">
            Monthly plans in credits. One credit is US$0.01; a sandbox-minute is 2 credits.
          </p>
          <div className="mt-10">
            <PricingPlans />
          </div>
        </div>
      </section>

      <section id="faq" aria-labelledby="faq-title" className="section">
        <div className="container-page grid gap-10 lg:grid-cols-[1fr_2fr] lg:gap-16 [&>*]:min-w-0">
          <div>
            <p className="eyebrow">FAQ</p>
            <h2 id="faq-title" className="section-title mt-3">
              Questions
            </h2>
          </div>
          <Faq />
        </div>
      </section>

      <section aria-labelledby="cta-title" className="section">
        <div className="container-page">
          <div className="relative overflow-hidden rounded-2xl bg-inverse px-6 py-16 text-center text-on-inverse md:py-20">
            <h2
              id="cta-title"
              className="mx-auto max-w-2xl text-[clamp(1.75rem,1.2rem+2.4vw,2.75rem)] font-semibold leading-tight tracking-tight text-balance"
            >
              Hand Windkeel the backlog.
            </h2>
            <div className="mt-8 flex justify-center">
              <a href="/request-access" className="btn btn-primary">
                Request access
                <ArrowRightIcon />
              </a>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
