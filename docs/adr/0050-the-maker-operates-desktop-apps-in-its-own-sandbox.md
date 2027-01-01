# ADR-0050: The maker operates desktop apps, on a virtual screen in its own sandbox

- Status: Accepted
- Date: 2026-12-26
- Extends: [ADR-0035](0035-maker-screenshots-are-not-evidence.md) (the maker's browser and its screenshots)

## Context

The maker can look at web pages with `windkeel-browse`, but it builds a desktop app blind: it cannot see a
window, click a button or type into a field. Devin gives its agent a Linux desktop for this.

## Decision

**A repository can give its maker a virtual desktop. It lives in the maker's sandbox and changes nothing
about verification.**

- §1 — **Opt-in per repository.** `makerDesktop` in `windkeel.config.json` (`enabled`, `startCommand`,
  `screen`) turns it on. It is off otherwise, because it costs an install on every run. The operator's
  kill switch is `WINDKEEL_MAKER_DESKTOP=off`.
- §2 — **What it is.** Xvfb, openbox, xdotool, wmctrl, xwininfo and scrot, installed with apt in the *install* phase,
  and `windkeel-desktop`, a sandbox-local helper the maker calls from its shell. It works the same with
  every harness, because it needs only a shell and a way to open a PNG.
- §3 — **Egress is unchanged.** The install phase adds only the distribution's package hosts. Apps run in
  the execution phase, under its narrowed egress. The screen has no TCP listener and nobody outside the
  sandbox can connect to it.
- §4 — **Two kinds of screenshot.** The ones the maker takes to see where to click stay in a scratch
  directory and die with the sandbox. The ones it names are written to `.windkeel/browser/` and follow
  ADR-0035 in full: harvested, capped, labelled unverified, expired after 30 days, never in the candidate.
- §5 — **The verifier gets nothing.** A verifier sandbox refuses the install, and `makerDesktop` is not part
  of the verifier's configuration. What the maker saw or did on the desktop is never evidence.
- §6 — **Failure is a note.** A failed install is a `desktop_unavailable` event on the feed, and the maker
  works without a desktop.

## Consequences

- Linux apps only. macOS and Windows apps cannot run in the sandbox.
- A maker on a desktop repository pays an apt install per run until environment snapshots bake it in.
- Looking at screenshots costs the maker's model image tokens. They land in the run's cost like any other
  tokens, and the spend rails bound them.
- A desktop repository's checks still need their own way to test the app: the verifier does not click
  through it. A `flows` command can, if the repository declares the tools it needs.
- People see kept screenshots, not a live view. Watching or taking over the desktop is out of scope here.

## Background

Alternatives considered:

- **The person's own computer.** Rejected: the maker is assumed hostile (ADR-0014) and must stay in a sandbox.
- **A provider's desktop image or API.** Rejected: it ties the maker to one sandbox provider, and the
  sandbox would no longer start from the image every other run uses.
- **A model vendor's computer-use tool.** Rejected: harnesses differ in what they support, and the harness is
  chosen per run (ADR-0027).
