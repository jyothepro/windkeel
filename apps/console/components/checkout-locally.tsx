"use client";

import { useState } from "react";
import type { LocalCheckout } from "../lib/checkout.ts";

export function CheckoutLocally({ checkout }: { checkout: LocalCheckout }) {
  const [copied, setCopied] = useState<string | null>(null);
  const copy = (text: string) =>
    void navigator.clipboard?.writeText(text).then(
      () => setCopied(text),
      () => setCopied(null),
    );
  const gitText = checkout.git.join(" && ");
  return (
    <details className="console-checkout" data-checkout>
      <summary>Check out locally</summary>
      <div className="oq-stack" style={{ ["--gap" as string]: "var(--space-2)" }}>
        <p className="oq-muted" style={{ margin: 0 }}>
          Run inside a clone of the repository. The pull request lands in a worktree beside it, on its own branch.
        </p>
        <div className="console-actions">
          <code className="oq-mono">{checkout.cli}</code>
          <button type="button" className="oq-button oq-button--ghost" onClick={() => copy(checkout.cli)}>
            {copied === checkout.cli ? "Copied" : "Copy"}
          </button>
        </div>
        <div className="console-actions">
          <code className="oq-mono">{gitText}</code>
          <button type="button" className="oq-button oq-button--ghost" onClick={() => copy(gitText)}>
            {copied === gitText ? "Copied" : "Copy git"}
          </button>
        </div>
      </div>
    </details>
  );
}
