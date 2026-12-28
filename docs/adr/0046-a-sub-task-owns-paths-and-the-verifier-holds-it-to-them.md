# ADR-0046: A sub-task owns paths, and the verifier holds it to them

- Status: Accepted
- Date: 2026-12-26
- Relates: [ADR-0036](0036-batches-group-verified-runs-and-never-gate-them.md) (batches still gate nothing),
  [ADR-0033](0033-playbooks-shape-the-maker-and-only-strengthen-the-verifier.md) (the same strengthen-only rule)

## Context

A fanout batch runs several makers on one repository at once. Nothing stopped two of them from
editing the same file, so their pull requests could conflict, or one could quietly undo the other.
Asking the makers to keep apart is not a guarantee: each is verified alone and cannot see the rest.

## Decision

**A task may carry a list of paths it owns, and the verifier fails a change to any other file.**

1. **The list.** A path ending in `/` is a directory and everything under it; any other is one exact
   file. Relative, no wildcards. Fanout items set it (`paths`), and two items of a batch may not
   overlap; a batch that does is refused before any run starts.
2. **The check.** The engine lists the files that differ between the base and the candidate with
   `git diff-tree`, renames off and submodules never ignored, and reports one `owned_paths_result`
   evidence item in the `checks` stage. Every file outside is a blocking finding. If git cannot
   answer, that blocks too.
3. **Strengthen only.** The list comes from the factory's database, never from the candidate. It
   adds a finding and removes nothing; a task without a list is verified exactly as before. An empty
   list owns nothing.
4. **The batch still gates nothing.** The list belongs to the task, and the check is part of that
   task's own verification.
5. **On the record.** The evidence manifest carries `owned_paths`, and the run report shows them.
   The maker is told its paths in the prompt, and a repair is told which files to put back.

## Consequences

- Disjoint paths prevent textual conflicts, not every one: two changes can still disagree in
  behaviour. Each pull request is reviewed on its own, as before.
- A sub-task that turns out to need another file fails instead of taking it. The paths have to be
  listed with tests, lockfiles and generated files in mind.
- A person who takes over a run with owned paths is held to them as well.
- Files that only a merge would change are not covered; the check reads the candidate against its base.
