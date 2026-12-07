import { safeGit } from "../infra/git.ts";

export type ReviewDelta = {
  from: string;
  to: string;
  available: true;
  stat: string;
  patch: string;
} | { available: false };

export async function readReviewDelta(cwd: string, from: string, to?: string): Promise<ReviewDelta> {
  const sha = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
  if (!to || !sha.test(from) || !sha.test(to)) return { available: false };
  const endpoints = await Promise.all([from, to].map((rev) =>
    safeGit(cwd, ["rev-parse", "--verify", rev + "^{commit}"])
  ));
  if (endpoints[0] !== from || endpoints[1] !== to) return { available: false };

  const args = ["diff", "--no-ext-diff", "--no-textconv"];
  const [stat, patch] = await Promise.all([
    safeGit(cwd, [...args, "--stat", from, to, "--"]),
    safeGit(cwd, [...args, from, to, "--"])
  ]);
  if (from !== to && !stat && !patch) return { available: false };
  return {
    from, to, available: true,
    stat: stat.slice(0, 4000) || "The revision is unchanged.",
    patch: patch.slice(0, 16_000)
  };
}

export function reviewPassInstructions(followup?: ReviewDelta): string {
  if (!followup) {
    return "Trace all affected behavior against the approved scope and read any changed files omitted from the excerpts. Check edge cases and test coverage. Return one batch of distinct blockers after the full pass. Group symptoms with the same cause.";
  }
  const evidence = followup.available
    ? `${followup.stat}\n\n${followup.patch}\n\nRead the complete delta with \`git diff ${followup.from} ${followup.to}\` if needed.`
    : "Previous review diff is unavailable. Verify against the full current change and report any evidence you cannot establish.";
  return `## Changes since the previous review

${evidence}

Verify every outstanding blocker and inspect the revised code and its affected callers and tests. Report a new blocker only for a regression introduced in rework or a previously missed release blocker in the approved scope. Explain the impact and why it must be fixed now. Put advisory suggestions in advisories.`;
}
