import { readFile, stat } from "node:fs/promises";
import path from "node:path";

import { readReviewDelta, reviewPassInstructions, type ReviewDelta } from "./review-followup.ts";
import { reviewPlanArtifact } from "../workflows/review-policy.ts";
import { repairJsonStringLiterals } from "../intake/schema.ts";
import { gitChangedFiles, gitCommitSubjects, gitDiffStat, safeExec, safeGit } from "../infra/git.ts";
import type { ToolId } from "../types.ts";
import { walkDir } from "../infra/walk-dir.ts";
import type { HarnessTask, ReviewState } from "../types.ts";
import { resolveComparisonBaseBranch, type PostTurnGitState, type PreparedWorkspace } from "../worktrees/worktrees.ts";
import {
  getReviewProfileDefinition,
  localReviewGuidance,
  resolveReviewerIndependence,
  resolveReviewProfile
} from "./profiles.ts";
import type { ReviewProfileId } from "../workflows/types.ts";
import type { WorkflowStep } from "../workflows/types.ts";

export interface ReviewFinding {
  file_path?: string;
  start_line?: number;
  end_line?: number;
  severity?: string;
  category?: string;
  confidence?: number;
  title?: string;
  rationale?: string;
  evidence?: string;
  fix_hint?: string;
  /** Legacy string comment (`file:line — note`). */
  text?: string;
}

export interface ReviewVerdict {
  decision: ReviewState;
  summary: string;
  comments: ReviewFinding[];
  /** True when fenced JSON could not be parsed even after legacy string-literal repair. */
  parseFailed?: boolean;
  advisories?: ReviewFinding[];
  coverageGaps?: string[];
}

export interface ReviewContext {
  workspace: {
    cwd: string;
    isRepo: boolean;
    repoPath?: string;
    branch?: string;
    baseBranch?: string;
    baseRevision?: string;
    localReview?: boolean;
    headSha?: string;
  };
  commitSubjects: string[];
  changedFiles: string[];
  diffStat: string;
  diff: string;
  diffTruncated: boolean;
  followup?: ReviewDelta;
  prefetchedFiles: string;
  authorReply: string;
  checksNote: string;
  mergeRequestNote: string;
}

export interface ReviewPromptInput {
  task: HarnessTask;
  authorAgent: ToolId;
  context: ReviewContext;
  memorySection?: string;
  step?: WorkflowStep;
  profile?: ReviewProfileId;
  reviewerIndependence?: boolean;
  supportingEvidence?: string;
}

const MAX_PREFETCH_FILES = 10;
const MAX_BYTES_PER_FILE = 8_000;
const MAX_PREFETCH_TOTAL = 32_000;

function formatIndependenceSection(enabled: boolean): string {
  if (!enabled) {
    return "## Reviewer independence\n\nUse the author's handoff as helpful context, but verify claims against the attached artifact and evidence.";
  }
  return "## Reviewer independence\n\nReview independently of the author. Do not accept claims, metrics, or implementation details without verifying them in the attached artifact, diff, or bounded supporting evidence.";
}

function formatArtifactSection(): string {
  return `## Target artifact

The author's final message and changed-file excerpts below are the primary artifact under review. Use bounded supporting evidence when supplied; read additional files in cwd only when excerpts are insufficient.`;
}

function formatSupportingEvidenceSection(supportingEvidence?: string): string {
  if (!supportingEvidence?.trim()) return "";
  return `## Bounded supporting evidence

${supportingEvidence.trim()}`;
}

async function readFileExcerpt(filePath: string, maxBytes: number): Promise<string> {
  try {
    const info = await stat(filePath);
    if (!info.isFile()) return "[not a file]";
    if (info.size > maxBytes * 4) return `[file too large: ${info.size} bytes]`;
    const content = await readFile(filePath, "utf8");
    if (content.length > maxBytes) return `${content.slice(0, maxBytes)}\n[truncated]`;
    return content;
  } catch {
    return "[unreadable]";
  }
}

async function listScratchFiles(cwd: string, maxEntries = 30): Promise<string[]> {
  return walkDir(cwd, {
    skipDirs: new Set([".git", "node_modules"]),
    maxDepth: 3,
    maxFiles: maxEntries,
    relativePaths: true,
    sortEntries: true
  });
}

async function prefetchChangedFiles(cwd: string, changedFiles: string[]): Promise<string> {
  const blocks: string[] = [];
  let total = 0;

  for (const file of changedFiles.slice(0, MAX_PREFETCH_FILES)) {
    const excerpt = await readFileExcerpt(path.join(cwd, file), MAX_BYTES_PER_FILE);
    const block = `### ${file}\n\`\`\`\n${excerpt}\n\`\`\``;
    if (total + block.length > MAX_PREFETCH_TOTAL) {
      blocks.push("[additional changed files omitted — read them in cwd if needed]");
      break;
    }
    blocks.push(block);
    total += block.length;
  }

  return blocks.length ? blocks.join("\n\n") : "(no readable changed files)";
}

function checksNoteFor(task: HarnessTask, head?: string, mode?: WorkflowStep["reviewCheckEvidence"]): string {
  if (mode === "recorded") {
    const record = task.validatedAuthorRevision;
    return (head && record?.revision === head && record.checks?.trim()) || "No verified check result for this revision.";
  }
  if (task.lastCheckFailure?.trim()) {
    return `Mechanical checks last failed:\n${task.lastCheckFailure.trim()}`;
  }
  return "Mechanical checks passed before this review (workflow advanced past checks).";
}

function mergeRequestNoteFor(task: HarnessTask): string {
  if (!task.mergeRequest) return "";
  const label = task.mergeRequest.provider === "github" ? "PR" : "MR";
  return `Open ${label} [#${task.mergeRequest.number}](${task.mergeRequest.url})`;
}

export async function gatherReviewContext(options: {
  task: HarnessTask;
  workspace: PreparedWorkspace;
  gitState: PostTurnGitState | null;
  checkEvidence?: WorkflowStep["reviewCheckEvidence"];
  authorReply: string;
  previousReviewRevision?: string;
  reviewedRevision?: string;
  localBase?: { branch: string; revision: string };
}): Promise<ReviewContext> {
  const { task, workspace, gitState, authorReply } = options;
  const reviewedRevision = options.reviewedRevision ?? gitState?.headSha;
  const base: ReviewContext = {
    workspace: {
      cwd: workspace.cwd,
      isRepo: workspace.isRepo,
      ...(workspace.repoPath !== undefined ? { repoPath: workspace.repoPath } : {}),
      ...(workspace.branch !== undefined ? { branch: workspace.branch } : {}),
      ...(reviewedRevision !== undefined ? { headSha: reviewedRevision } : {})
    },
    commitSubjects: [],
    changedFiles: [],
    diffStat: "",
    diff: gitState?.diff ?? "",
    diffTruncated: Boolean(gitState?.diff?.includes("[diff truncated]")),
    prefetchedFiles: "",
    authorReply,
    checksNote: checksNoteFor(task, reviewedRevision, options.reviewedRevision ? "recorded" : options.checkEvidence),
    mergeRequestNote: mergeRequestNoteFor(task)
  };

  if (!workspace.isRepo) {
    const scratchFiles = await listScratchFiles(workspace.cwd);
    base.changedFiles = scratchFiles;
    base.prefetchedFiles = await prefetchChangedFiles(workspace.cwd, scratchFiles);
    return base;
  }

  const { localBase } = options;
  const baseBranch = localBase?.branch ?? (workspace.repoPath ? await resolveComparisonBaseBranch(workspace.repoPath) : "main");
  base.workspace.baseBranch = baseBranch;
  const baseRevision = localBase?.revision ?? await safeGit(workspace.cwd, ["merge-base", baseBranch, reviewedRevision ?? "HEAD"]);
  if (baseRevision) base.workspace.baseRevision = baseRevision;
  const comparison = localBase?.revision ?? baseBranch;
  if (localBase) {
    base.workspace.localReview = true;
    const patch = await safeExec(workspace.cwd, "git", ["diff", "--no-ext-diff", "--no-textconv", comparison, reviewedRevision ?? "HEAD"]);
    base.diff = patch.slice(0, 24_000);
    base.diffTruncated = patch.length > base.diff.length;
  }

  base.commitSubjects = await gitCommitSubjects(workspace.cwd, comparison);
  base.changedFiles = await gitChangedFiles(workspace.cwd, comparison);
  if (options.previousReviewRevision) {
    base.followup = await readReviewDelta(workspace.cwd, options.previousReviewRevision, reviewedRevision);
  }
  base.diffStat = await gitDiffStat(workspace.cwd, comparison, 2000);

  base.prefetchedFiles = await prefetchChangedFiles(workspace.cwd, base.changedFiles);
  return base;
}

function formatWorkspaceSection(context: ReviewContext): string {
  const { workspace } = context;
  if (!workspace.isRepo) {
    return `## Workspace (author scratch directory)

The harness prepared the author's working directory for this review. You run inside it with read-only intent.

- Workspace cwd: ${workspace.cwd}
- Changed files: ${context.changedFiles.length ? context.changedFiles.map((f) => `- ${f}`).join("\n") : "- (none listed)"}

Read files in cwd when the excerpts below are not enough. Do not modify files.`;
  }

  const checkedOut = workspace.localReview ? "checked local revision" : "pushed branch";
  return `## Workspace (author branch checked out)

The harness reused the author's isolated git worktree at the ${checkedOut}. You run inside it with read-only intent.

- Workspace cwd: ${workspace.cwd}
- Destination repo: ${workspace.repoPath ?? "(unknown)"}
- Branch: ${workspace.branch ?? "(unknown)"}
- Base branch: ${workspace.baseBranch ?? "main"}${workspace.baseRevision ? ` (merge base: ${workspace.baseRevision})` : ""}
- HEAD: ${workspace.headSha ?? "(unknown)"}
${context.mergeRequestNote ? `- Merge request: ${context.mergeRequestNote}` : ""}

The diff and file excerpts below were gathered programmatically from this checkout. Read additional files in cwd only when you need surrounding context. Do not modify files, commit, or push.`;
}

export function buildReviewerPrompt(input: ReviewPromptInput): string {
  const { task, authorAgent, context, memorySection = "", supportingEvidence } = input;
  const profile = input.profile ?? (input.step ? resolveReviewProfile(input.step) : "code");
  const profileDefinition = getReviewProfileDefinition(profile);
  const remediation = task.reviewRemediation;
  const reviewStepId = input.step?.id ?? task.workflowRun?.currentStepId;
  const previousFindings = remediation?.reviewStepId === reviewStepId ? remediation?.findings : undefined;
  const priorReviewSection = previousFindings
    ? `## Findings from the previous review\n\nVerify each outstanding finding against the current revision before approving. Include the evidence that resolved it and carry unresolved blockers into the verdict.\n\n${previousFindings}\n\n` : "";
  const approvedPlan = reviewPlanArtifact(task.workflowRun);
  const decision = task.workflowRun?.planDecision;
  const planContext = approvedPlan && decision?.status === "approved" && approvedPlan.version === decision.version &&
    decision.policyRevision === task.workflowRun?.reviewPolicy?.revision
    ? `## Approved plan\n\n${approvedPlan.content}\n\n` : "";
  const reviewerIndependence =
    input.reviewerIndependence ??
    (input.step ? resolveReviewerIndependence(input.step, profile) : true);
  const commitSection = context.commitSubjects.length
    ? context.commitSubjects.map((subject) => `- ${subject}`).join("\n")
    : "- (none)";
  const changedFilesSection = context.changedFiles.length
    ? context.changedFiles.map((file) => `- ${file}`).join("\n")
    : "- (none)";
  const diffSections = profileDefinition.includeDiffSections
    ? `## Commits on branch
${commitSection}

## Changed files
${changedFilesSection}

## Diff stat
${context.diffStat || "(no diff stat)"}

## Diff against base branch
${context.diff || "(no diff captured)"}${context.diffTruncated ? "\n\n[diff truncated — use changed-file excerpts and cwd reads for full context]" : ""}

`
    : `## Artifact files
${changedFilesSection}

`;

  return `You are the *reviewer* for a harness task. The author agent (${authorAgent}) finished their turn and the harness prepared this review context for you.

Review profile: \`${profile}\` (${profileDefinition.label}). The full rubric is inlined below — do not depend on \`read_skill\` for it.

${memorySection ? `${memorySection}\n` : ""}${formatIndependenceSection(reviewerIndependence)}

${formatWorkspaceSection(context)}

## Task title
${task.title}

## Task description
${task.description}

${planContext}${priorReviewSection}## Author's final message
${context.authorReply || "(no final message provided)"}

## Checks
${context.checksNote}

${profileDefinition.emphasizeArtifact ? `${formatArtifactSection()}\n\n` : ""}${diffSections}## Changed-file excerpts
${context.prefetchedFiles}

${formatSupportingEvidenceSection(supportingEvidence)}

${profileDefinition.standards}

${profileDefinition.includeDiffSections ? reviewPassInstructions(context.followup ?? (previousFindings ? { available: false } : undefined)) : ""}

${context.workspace.localReview ? localReviewGuidance("reviewer") + "\n\n" : ""}${profileDefinition.outputGuidance}`;
}

function parseStructuredComment(raw: unknown): ReviewFinding | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    return trimmed ? { text: trimmed } : null;
  }
  if (!raw || typeof raw !== "object") return null;

  const entry = raw as Record<string, unknown>;
  const title = typeof entry["title"] === "string" ? entry["title"].trim() : "";
  const rationale = typeof entry["rationale"] === "string" ? entry["rationale"].trim() : "";
  const evidence = typeof entry["evidence"] === "string" ? entry["evidence"].trim() : "";
  const text = typeof entry["text"] === "string" ? entry["text"].trim() : "";

  if (!title && !rationale && !evidence && !text) return null;

  return {
    ...(typeof entry["file_path"] === "string" ? { file_path: entry["file_path"] } : {}),
    ...(typeof entry["start_line"] === "number" ? { start_line: entry["start_line"] } : {}),
    ...(typeof entry["end_line"] === "number" ? { end_line: entry["end_line"] } : {}),
    ...(typeof entry["severity"] === "string" ? { severity: entry["severity"] } : {}),
    ...(typeof entry["category"] === "string" ? { category: entry["category"] } : {}),
    ...(typeof entry["confidence"] === "number" ? { confidence: entry["confidence"] } : {}),
    ...(title ? { title } : {}),
    ...(rationale ? { rationale } : {}),
    ...(evidence ? { evidence } : {}),
    ...(typeof entry["fix_hint"] === "string" ? { fix_hint: entry["fix_hint"] } : {}),
    ...(text ? { text } : {})
  };
}

export function formatReviewFinding(finding: ReviewFinding): string {
  if (finding.text) return finding.text;

  const location =
    finding.file_path && finding.start_line
      ? `${finding.file_path}:${finding.start_line}${finding.end_line && finding.end_line !== finding.start_line ? `-${finding.end_line}` : ""}`
      : finding.file_path ?? "unknown";
  const severity = finding.severity ? `[${finding.severity}] ` : "";
  const title = finding.title ?? "Issue";
  const rationale = finding.rationale ? `: ${finding.rationale}` : "";
  const evidence = finding.evidence ? ` (evidence: ${finding.evidence})` : "";
  const fix = finding.fix_hint ? ` — fix: ${finding.fix_hint}` : "";

  return `${severity}${location} — ${title}${rationale}${evidence}${fix}`;
}

export function formatReviewRemediation(verdict: ReviewVerdict, instruction = "Fix the issues, commit, and push again."): string {
  const details =
    verdict.comments.length > 0
      ? verdict.comments.map((comment) => `- ${formatReviewFinding(comment)}`).join("\n")
      : "- (see summary)";

  const feedback = `Reviewer requested changes:\n\n${verdict.summary}\n\nFindings:\n${details}`;
  return instruction ? `${feedback}\n\n${instruction}` : feedback;
}

function parseReviewerVerdictJson(candidate: string): { json: unknown } | { error: string } {
  const text = candidate.trim();
  try {
    return { json: JSON.parse(text) };
  } catch (firstError) {
    try {
      return { json: JSON.parse(repairJsonStringLiterals(text)) };
    } catch {
      const message = firstError instanceof Error ? firstError.message : "Invalid JSON";
      return { error: message };
    }
  }
}

interface ReviewerVerdictOutput {
  decision?: unknown;
  summary?: unknown;
  comments?: unknown;
  advisories?: unknown;
  coverage_gaps?: unknown;
}

function isParsedReviewerVerdictObject(value: unknown): value is ReviewerVerdictOutput {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseFindings(entries: unknown): ReviewFinding[] {
  return Array.isArray(entries)
    ? entries.map(parseStructuredComment).filter((entry) => entry !== null)
    : [];
}

export function verdictFromParsedJson(json: ReviewerVerdictOutput): ReviewVerdict {
  const decisionRaw = String(json.decision ?? "comment").toLowerCase();
  const comments = parseFindings(json.comments);
  const advisories = parseFindings(json.advisories);
  const coverageGaps = Array.isArray(json.coverage_gaps)
    ? json.coverage_gaps.filter((entry): entry is string => typeof entry === "string" && Boolean(entry.trim()))
    : [];
  const decision: ReviewState =
    comments.length > 0
      ? "changes_requested"
      : decisionRaw === "request_changes" || decisionRaw === "comment"
        ? "changes_requested"
        : (decisionRaw === "approve" || decisionRaw === "approved") && !coverageGaps.length
          ? "approved"
          : "none";
  const summary = typeof json.summary === "string" ? json.summary : "";
  return { decision, summary, comments, ...(advisories.length ? { advisories } : {}), ...(coverageGaps.length ? { coverageGaps } : {}) };
}

function extractReviewerStringField(candidate: string, field: "decision" | "summary"): string {
  const match = candidate.match(new RegExp(`"${field}"\\s*:\\s*"((?:\\\\.|[^"\\\\])*)"`, "i"));
  if (!match?.[1]) return "";
  try {
    return JSON.parse(`"${match[1]}"`) as string;
  } catch {
    return match[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
  }
}

function fallbackVerdictFromMalformedJson(candidate: string): ReviewVerdict | null {
  const decisionRaw = extractReviewerStringField(candidate, "decision").toLowerCase();
  if (!decisionRaw) return null;
  const hasComments = /"comments"\s*:\s*\[\s*\{/i.test(candidate);
  if (!hasComments && decisionRaw !== "request_changes" && decisionRaw !== "comment") return null;
  return {
    decision: "changes_requested",
    summary: extractReviewerStringField(candidate, "summary"),
    comments: []
  };
}

export function parseReviewerVerdict(reply: string): ReviewVerdict {
  const fence = reply.match(/```json\s*([\s\S]+?)```/i);
  const candidate = fence?.[1] ?? reply;
  const parsed = parseReviewerVerdictJson(candidate);
  if ("error" in parsed) {
    const fallback = fallbackVerdictFromMalformedJson(candidate);
    if (fallback) return fallback;
    return { decision: "none", summary: reply.slice(0, 200), comments: [], parseFailed: true };
  }
  if (!isParsedReviewerVerdictObject(parsed.json)) {
    return { decision: "none", summary: reply.slice(0, 200), comments: [], parseFailed: true };
  }
  return verdictFromParsedJson(parsed.json);
}
