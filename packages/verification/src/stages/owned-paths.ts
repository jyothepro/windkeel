import type { ExecutionEnvironment } from "../exec/environment.js";
import type { Finding } from "../evidence/format.js";
import { withExitTrailer } from "../evidence/transcript.js";
import { OWNED_PATHS_EVIDENCE_TYPE, pathsOutside } from "../owned-paths.js";
import { CHECK_COULD_NOT_RUN_REASON, type CheckRun } from "./checks.js";

const MAX_FINDINGS = 50;

export async function runOwnedPaths(
  execEnv: ExecutionEnvironment,
  id: string,
  runner: string,
  input: { repo: string; baseSha: string; headSha: string; ownedPaths: readonly string[] },
): Promise<CheckRun> {
  const args = [
    "diff-tree",
    "-r",
    "-z",
    "--name-only",
    "--no-renames",
    "--no-commit-id",
    "--ignore-submodules=none",
    input.baseSha,
    input.headSha,
  ];
  const command = `git ${args.join(" ")}`;
  const started = Date.now();
  const result = await execEnv.exec("git", { args, cwd: input.repo, maxBuffer: 32 * 1024 * 1024 });
  const duration = Date.now() - started;
  const listed = result.status === 0 && !result.error;
  const changed = listed ? result.stdout.split("\0").filter(Boolean) : [];
  const outside = pathsOutside(input.ownedPaths, changed);
  const transcriptPath = `evidence/${id}-owned-paths.log`;
  const why = result.error ?? (result.stderr.trim() || `exit ${result.status}`);
  const shown = outside.slice(0, MAX_FINDINGS);
  const findings: Finding[] = !listed
    ? [
        {
          id: "F-owned-paths-could-not-run",
          severity: "blocking",
          category: "owned-paths",
          claim: `the files this change touches could not be listed: ${why.slice(0, 300)}`,
          failure_scenario:
            "This sub-task may only change the paths it owns. Without the list the gate cannot tell, so it blocks",
        },
      ]
    : shown.map((file, i) => ({
        id: `F-owned-paths-${i + 1}`,
        severity: "blocking" as const,
        category: "owned-paths",
        claim:
          `the change touches \`${file}\`, which this sub-task does not own` +
          (i === shown.length - 1 && outside.length > shown.length
            ? ` (and ${outside.length - shown.length} more files outside its paths)`
            : ""),
        location: file,
        failure_scenario:
          "Another sub-task of the same split may be changing this file at the same time; the two pull requests would conflict or overwrite each other",
      }));
  const summary = !listed
    ? "the changed files could not be listed"
    : outside.length
      ? `${outside.length} of ${changed.length} changed file(s) are outside the paths this sub-task owns`
      : `all ${changed.length} changed file(s) are inside the paths this sub-task owns`;
  return {
    evidence: {
      id,
      stage: "checks",
      type: OWNED_PATHS_EVIDENCE_TYPE,
      status: findings.length ? "failed" : "passed",
      summary,
      ...(listed ? {} : { reason: `${CHECK_COULD_NOT_RUN_REASON} — ${why.slice(0, 300)}` }),
      ...(result.status === null
        ? {}
        : { producer: { command, exit_code: result.status, duration_ms: duration } }),
      environment: { runner, node: process.versions.node, clean_checkout: runner !== "local" },
      transcript: transcriptPath,
      ...(findings.length ? { findings } : {}),
    },
    transcript: withExitTrailer(
      [
        `$ ${command}`,
        `owned: ${input.ownedPaths.join(", ") || "(none)"}`,
        ...changed.map((file) => `${outside.includes(file) ? "outside" : "owned  "}  ${file}`),
        ...(listed ? [] : [why]),
      ].join("\n"),
      result.status ?? "none",
    ),
    transcriptPath,
  };
}
