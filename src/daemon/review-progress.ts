import { createHash } from "node:crypto";
import type { ReviewVerdict } from "../core/review/code-review.ts";
import type { ReviewProgress, ReviewRemediation } from "../core/review/rework.ts";
import { inspectGit } from "./author-attempt.ts";

function findingKey(...fields: (string | undefined)[]): string {
  const values = fields.map(value => (value ?? "").trim().toLowerCase().replace(/\s+/g, " "));
  return createHash("sha256").update(JSON.stringify(values)).digest("hex");
}

async function contentAt(cwd: string, revision?: string): Promise<string | undefined> {
  if (!revision || !/^[0-9a-f]{40,64}$/i.test(revision)) return undefined;
  try {
    const tree = await inspectGit(cwd, ["rev-parse", "--verify", revision + "^{tree}"]);
    return /^[0-9a-f]{40,64}$/i.test(tree) ? tree : undefined;
  } catch {
    return undefined;
  }
}

export async function reviewProgress(
  cwd: string, revision: string | undefined, verdict: ReviewVerdict
): Promise<ReviewProgress> {
  const findings = verdict.comments.flatMap(comment => {
    const title = comment.title ?? comment.text?.replace(/:\d+(?:-\d+)?(?=\s+—\s)/, "");
    const detail = comment.rationale ?? comment.fix_hint;
    if (!title?.trim() && !detail?.trim() && !comment.evidence?.trim()) return [];
    return [findingKey(comment.file_path, title, detail, comment.evidence)];
  });
  if (!verdict.comments.length && verdict.summary.trim()) findings.push(findingKey(verdict.summary));
  const content = await contentAt(cwd, revision);
  return {
    ...(revision ? { revision } : {}), ...(content ? { content } : {}),
    findings: [...new Set(findings)]
  };
}

export async function reviewHistory(cwd: string, previous?: ReviewRemediation): Promise<ReviewProgress[]> {
  if (!previous) return [];
  if (previous.progress) return previous.progress;
  // Older tasks saved only the formatted feedback. Its identity cannot be matched
  // reliably to individual findings, so require a deliberate retry for those tasks.
  const content = await contentAt(cwd, previous.reviewedRevision);
  return [{
    ...(previous.reviewedRevision ? { revision: previous.reviewedRevision } : {}),
    ...(content ? { content } : {}), findings: []
  }];
}
