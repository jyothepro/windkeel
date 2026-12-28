"use client";

import {
  SegmentedControl,
  SegmentedControlIndicator,
  SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import { useState } from "react";

type Mode = "byok" | "managed";

type Plan = {
  name: string;
  price: number;
  credits: number;
  featured?: boolean;
  label?: string;
};

const CREDITS_PER_SANDBOX_MINUTE = 2;

const PLANS: Record<Mode, readonly Plan[]> = {
  byok: [
    { name: "Starter", price: 20, credits: 2000 },
    { name: "Pro", price: 50, credits: 5250, featured: true },
    { name: "Team", price: 100, credits: 11000 },
  ],
  managed: [
    { name: "Managed Lite", price: 20, credits: 2000, label: "Try Windkeel's models" },
    { name: "Managed", price: 50, credits: 5000 },
    { name: "Managed Plus", price: 100, credits: 10000, featured: true },
    { name: "Managed Max", price: 200, credits: 20000 },
  ],
};

const SUMMARY: Record<Mode, string> = {
  byok: "Models run on your own Anthropic or OpenAI key. Credits pay for sandbox compute only, for the maker and the verifier.",
  managed: "One price covers AI on Windkeel's models and sandbox compute. AI is billed at cost.",
};

const number = new Intl.NumberFormat("en-US");

function detail(mode: Mode, plan: Plan): string {
  if (mode === "byok") {
    return `Up to ${number.format(plan.credits / CREDITS_PER_SANDBOX_MINUTE)} sandbox-minutes of compute.`;
  }
  if (plan.label) return "A way to try Windkeel's models. Add top-ups or move to Managed when you need more.";
  return "Compute and AI at cost. Minutes depend on how much AI your runs use.";
}

export function PricingPlans() {
  const [mode, setMode] = useState<Mode>("byok");
  const plans = PLANS[mode];

  return (
    <div>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <SegmentedControl
          aria-label="Which models run your work"
          value={mode}
          onValueChange={(next) => {
            if (next === "managed" || next === "byok") setMode(next);
          }}
        >
          <SegmentedControlIndicator />
          <SegmentedControlItem value="byok">Your own model key</SegmentedControlItem>
          <SegmentedControlItem value="managed">Windkeel models</SegmentedControlItem>
        </SegmentedControl>
        <p className="max-w-md text-sm text-muted" aria-live="polite">
          {SUMMARY[mode]}
        </p>
      </div>

      <ul className={`mt-8 grid gap-4 sm:grid-cols-2 ${plans.length === 3 ? "lg:grid-cols-3" : "lg:grid-cols-4"}`}>
        {plans.map((plan) => (
          <li
            key={plan.name}
            className={`card flex flex-col p-6 ${plan.featured ? "border-accent ring-1 ring-accent" : ""}`}
          >
            <p className="h-5 text-xs font-medium text-accent-ink">{plan.featured ? "Recommended" : ""}</p>
            <h3 className="mt-2 text-base font-semibold">{plan.name}</h3>
            {plan.label ? <p className="mt-1 text-sm text-muted">{plan.label}</p> : null}
            <p className="mt-4 flex items-baseline gap-1">
              <span className="text-4xl font-semibold tracking-tight tabular-nums">${plan.price}</span>
              <span className="text-sm text-muted">/ month</span>
            </p>
            <p className="mt-2 text-sm font-medium tabular-nums">{number.format(plan.credits)} credits a month</p>
            <p className="mt-1 text-sm text-muted">{detail(mode, plan)}</p>
            <div className="mt-auto pt-6">
              <a
                href="/request-access"
                className={`btn w-full ${plan.featured ? "btn-primary" : "btn-secondary"}`}
                aria-label={`Request access to ${plan.name}`}
              >
                Request access
              </a>
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-6 text-sm text-muted">
        Need more?{" "}
        <a href="/request-access" className="font-medium text-fg underline underline-offset-4">
          Talk to us
        </a>
        .
      </p>
    </div>
  );
}
