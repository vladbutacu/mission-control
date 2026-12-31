import { randomUUID } from "node:crypto";

import { resolveLaunchByIds } from "../core/agents/config/launch.ts";
import { routeIdentity } from "../core/agents/config/profile.ts";
import { localReviewGuidance } from "../core/review/profiles.ts";
import { reviewBeforePushForWorkflow } from "../core/workflows/local-review.ts";
import { parseReviewerVerdict } from "../core/review/code-review.ts";
import { canRetryReviewRole, createReviewTeamSnapshot, recoverReviewTeamRun, runReviewTeam, type ReviewTeamConfig, type ReviewTeamRoleResult, type ReviewTeamRun, type ReviewTeamVerdict } from "../core/review/review-team.ts";
import { getTask, updateTask } from "../core/tasks/tasks.ts";
import { getProject } from "../core/projects/registry.ts";
import { safeGit } from "../core/infra/git.ts";
import { readSkill } from "../core/catalog/skills-catalog.ts";
import type { HarnessTask, ModelPoolId, ToolId } from "../core/types.ts";
import { loadWorkflow } from "../core/workflows/index.ts";
import { createRunnerForRouting } from "../runners/index.ts";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../runners/types.ts";
import type { RunEventInput } from "../core/runs/events.ts";

const SUPPORTED_WORKFLOWS = new Set(["code-feature", "code-feature-v2", "code-feature-v3"]);
const JSON_FENCE = String.fromCharCode(96).repeat(3);

interface ReviewTeamDispatch {
  reviewerAttempts: number;
  initialRoleResults: Partial<Record<ReviewTeamConfig["roles"][number]["id"], ReviewTeamRoleResult>>;
}

interface ReviewTeamCandidate {
  baseRevision: string;
  candidateRevision: string;
  diff: string;
  diffTruncated?: boolean;
  evidence?: string;
}

function normalizedModelName(value: string): string {
  return value.trim().toLocaleLowerCase();
}

async function validateTeamConfig(root: string, config: ReviewTeamConfig): Promise<void> {
  if (config.roles.length !== 2 || config.maxConcurrency < 2) throw new Error("Review teams require two concurrent specialist roles.");
  if (new Set(config.roles.map(role => role.id)).size !== 2) throw new Error("Review team roles must be distinct.");
  for (const role of config.roles) {
    const launch = await resolveLaunchByIds(root, role.model.toolId, role.model.modelPoolId);
    if (!launch || !launch.tool.enabled || !launch.pool.enabled) throw new Error("The configured model for " + role.label + " is unavailable.");
    if (role.model.name && normalizedModelName(role.model.name) !== normalizedModelName(launch.pool.displayName)) {
      throw new Error("The configured model for " + role.label + " changed. Preview the review team again.");
    }
    if (role.model.identity && role.model.identity !== routeIdentity(launch.pool)) {
      throw new Error("The configured model identity for " + role.label + " changed. Preview the review team again.");
    }
    if (role.estimatedCost.billing !== (launch.pool.cost ?? (launch.pool.tier === "free" ? "free" : "unknown")) ||
        JSON.stringify(role.estimatedCost.rates ?? null) !== JSON.stringify(launch.pool.rates ?? null)) {
      throw new Error("The cost profile for " + role.label + " changed. Preview the review team again.");
    }
  }
}

function asTeamVerdict(reply: string): ReviewTeamVerdict {
  const parsed = parseReviewerVerdict(reply);
  const decision = parsed.parseFailed || parsed.coverageGaps?.length
    ? "incomplete"
    : parsed.decision === "approved" ? "approve"
      : parsed.decision === "changes_requested" ? "request_changes" : "incomplete";
  return {
    decision,
    summary: parsed.summary,
    findings: parsed.comments.map(comment => ({
      roleId: "correctness",
      severity: comment.severity ?? "MEDIUM",
      title: comment.title ?? comment.text ?? "Review finding",
      rationale: comment.rationale ?? "",
      evidence: comment.evidence ?? "",
      ...(comment.file_path ? { filePath: comment.file_path } : {}),
      ...(comment.start_line ? { startLine: comment.start_line } : {})
    }))
  };
}

function promptForRole(task: { title: string; description: string }, candidate: { baseRevision: string; candidateRevision: string; diff: string }, config: ReviewTeamConfig["roles"][number], skills: string[], localReview: boolean): string {
  return "## Ticket\n\n" + task.title + "\n\n" + task.description + "\n\n" +
    "## Frozen candidate\n\nBase revision: " + candidate.baseRevision + "\nCandidate revision: " + candidate.candidateRevision +
    "\n\n```diff\n" + candidate.diff + "\n```\n\n" +
    "## Specialist review assignment\n\nRole: " + config.label + "\n\n" + config.instructions + "\n\n" +
    (skills.length ? skills.join("\n\n") + "\n\n" : "") +
    "## Permitted evidence\n\n" + config.permittedEvidence.map(evidence => "- " + evidence).join("\n") + "\n\n" +
    "## Review rules\n\nReview only the candidate diff, base revision, ticket and skill instructions listed above. Do not inspect workspace files, memory, author messages or sibling results. Anchor actionable findings to changed lines and quote evidence verbatim. Return incomplete when required evidence is missing. Do not modify or publish changes.\n\n" +
    (localReview ? localReviewGuidance("specialist") + "\n\n" : "") +
    "## Output format\n\nReply with a fenced JSON object using this schema.\n\n" + JSON_FENCE + "json\n" +
    "{\n  \"decision\": \"approve\" | \"request_changes\" | \"incomplete\",\n  \"summary\": \"one sentence\",\n  \"comments\": [{ \"severity\": \"CRITICAL|HIGH|MEDIUM|LOW\", \"category\": \"BUG|TEST_COVERAGE\", \"confidence\": 0.9, \"title\": \"short title\", \"rationale\": \"impact\", \"evidence\": \"verbatim candidate evidence\", \"file_path\": \"path\", \"start_line\": 1, \"fix_hint\": \"optional\" }],\n  \"advisories\": [],\n  \"coverage_gaps\": []\n}\n" + JSON_FENCE + "\n\nApprove only when there are no actionable comments and no coverage gaps.";
}

function aggregateReply(run: ReviewTeamRun): string {
  const comments = (run.findings ?? []).map(finding => ({
    file_path: finding.filePath,
    start_line: finding.startLine,
    severity: finding.severity,
    title: finding.title,
    rationale: finding.rationale,
    evidence: finding.evidence,
    roles: finding.roles
  }));
  const failed = Object.entries(run.roleResults).filter(([, result]) => result?.status !== "completed")
    .map(([role, result]) => role + ": " + (result?.status ?? "missing") + (result?.status === "failed" ? " (" + result.error + ")" : ""));
  const decision = run.decision === "approved" ? "approve" : run.decision === "changes_requested" ? "request_changes" : "incomplete";
  const summary = run.disagreement
    ? "Specialist reviewers disagreed. Review the attributed findings and decisions."
    : failed.length ? "Required reviews did not all complete. " + failed.join("; ")
      : decision === "approve" ? "Both specialist reviewers approved the candidate."
        : "Specialist reviewers requested changes.";
  return JSON_FENCE + "json\n" + JSON.stringify({ decision, summary, comments: decision === "incomplete" ? [] : comments, coverage_gaps: failed }, null, 2) + "\n" + JSON_FENCE;
}

async function persistTeamRun(root: string, taskId: string, config: ReviewTeamConfig, run: ReviewTeamRun): Promise<void> {
  const { diff: _diff, evidence: _evidence, ...snapshot } = run.snapshot;
  const persisted = { ...run, snapshot };
  await updateTask(root, taskId, task => {
    if (task.reviewTeamConfig?.version !== config.version) return task;
    const runs = [...(task.reviewTeamRuns ?? []).filter(entry => entry.id !== run.id), persisted].slice(-8);
    return { ...task, reviewTeamRuns: runs };
  });
}

export class ReviewTeamRunner implements AgentRunner {
  readonly agent: ToolId;
  readonly reviewerAttempts: number;
  private activeController: AbortController | null = null;
  private readonly root: string;
  private readonly config: ReviewTeamConfig;
  private readonly runners: AgentRunner[];
  private readonly candidate: ReviewTeamCandidate;
  private readonly skillContent: Partial<Record<ReviewTeamConfig["roles"][number]["id"], string[]>>;
  private readonly initialRoleResults: Partial<Record<ReviewTeamConfig["roles"][number]["id"], ReviewTeamRoleResult>>;

  constructor(root: string, config: ReviewTeamConfig, runners: AgentRunner[], candidate: ReviewTeamCandidate, dispatch: ReviewTeamDispatch = {
    reviewerAttempts: 2,
    initialRoleResults: {} as Partial<Record<ReviewTeamConfig["roles"][number]["id"], ReviewTeamRoleResult>>
  }, skillContent: ReviewTeamRunner["skillContent"] = {}) {
    this.root = root;
    this.config = config;
    this.runners = runners;
    this.candidate = candidate;
    this.reviewerAttempts = dispatch.reviewerAttempts;
    this.initialRoleResults = dispatch.initialRoleResults;
    this.skillContent = skillContent;
    this.agent = runners[0]?.agent ?? config.roles[0]!.model.toolId;
  }

  abort(): void {
    this.activeController?.abort();
    for (const runner of this.runners) runner.abort();
  }

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    const activeController = new AbortController();
    this.activeController = activeController;
    const task = request.task;
    const workflowId = task.workflowRun?.workflowId;
    if (!workflowId || !SUPPORTED_WORKFLOWS.has(workflowId)) throw new Error("Review teams are enabled only for code-feature workflows.");
    const workflow = await loadWorkflow(this.root, workflowId);
    if (workflow.steps["review"]?.kind !== "review" || workflow.steps["review"]?.id !== "review") {
      throw new Error("Review teams require the coding workflow's final review step.");
    }
    if (task.reviewTeamConfig?.version !== this.config.version) throw new Error("The review team configuration changed before dispatch.");
    await validateTeamConfig(this.root, this.config);
    const baseRevision = this.candidate.baseRevision;
    const candidateRevision = this.candidate.candidateRevision || await safeGit(request.cwd, ["rev-parse", "HEAD"]) || "unknown";
    const snapshot = createReviewTeamSnapshot({
      baseRevision,
      candidateRevision,
      diff: this.candidate.diff,
      evidence: this.candidate.evidence ?? "Bounded review evidence is included in each isolated reviewer prompt."
    });
    const candidatePrompt = { baseRevision, candidateRevision, diff: this.candidate.diff };
    const sessionOwners = new Map<string, string>();
    const reviewTeamRunId = randomUUID();
    const candidateStatus = await safeGit(request.cwd, ["status", "--porcelain"]);
    let progressWrites = Promise.resolve();
    const isCurrent = async (): Promise<boolean> => {
      const current = await getTask(this.root, task.id);
      if (!current || current.reviewTeamConfig?.version !== this.config.version || current.title !== task.title || current.description !== task.description) return false;
      const revision = await safeGit(request.cwd, ["rev-parse", "HEAD"]);
      const status = await safeGit(request.cwd, ["status", "--porcelain"]);
      return revision === candidateRevision && status === candidateStatus;
    };
    const run = await runReviewTeam({
      config: this.config,
      snapshot,
      isCurrent,
      signal: activeController.signal,
      initialRoleResults: this.initialRoleResults,
      runId: reviewTeamRunId,
      onProgress: roleResults => {
        const run: ReviewTeamRun = {
          id: reviewTeamRunId,
          ...(request.runId ? { outerRunId: request.runId } : {}),
          configVersion: this.config.version,
          snapshot,
          status: "running",
          roleResults
        };
        progressWrites = progressWrites.then(() => persistTeamRun(this.root, task.id, this.config, run));
        return progressWrites;
      },
      execute: async (role, _frozen, signal) => {
        const index = this.config.roles.indexOf(role);
        const roleRunner = this.runners[index];
        if (!roleRunner) throw new Error("No runner is available for " + role.label + ".");
        const roleRunId = randomUUID();
        let reusedAuthorSession = false;
        let reusedReviewerSession = false;
        const captureSession = (id: string): void => {
          if (id === task.agentSessionId) reusedAuthorSession = true;
          const owner = sessionOwners.get(id);
          if (owner && owner !== role.id) reusedReviewerSession = true;
          else sessionOwners.set(id, role.id);
        };
        const abortRole = (): void => roleRunner.abort();
        signal.throwIfAborted();
        signal.addEventListener("abort", abortRole, { once: true });
        let result: AgentTurnResult;
        try {
          result = await roleRunner.runTurn({
            // Keep the project isolation policy without inheriting the author's MCP or extension launch.
            task,
            cwd: request.cwd,
            ...(request.harnessRoot && { harnessRoot: request.harnessRoot }),
            ...(request.onActivity && { onActivity: request.onActivity }),
            mode: "plan",
            prompt: promptForRole(task, candidatePrompt, role, this.skillContent[role.id] ?? [],
              reviewBeforePushForWorkflow(workflow)?.reviewStepId === "review"),
            turnNumber: 1,
            label: "review-" + role.id,
            runId: roleRunId,
            live: false,
            onOutput: chunk => request.onOutput?.("[" + role.id + "] " + chunk),
            onSessionId: captureSession,
            onEvent: event => request.onEvent?.({ ...event, reviewerRole: role.id } as RunEventInput)
          });
        } finally {
          signal.removeEventListener("abort", abortRole);
        }
        if (result.sessionId) captureSession(result.sessionId);
        if (signal.aborted) throw new Error("Reviewer branch was cancelled.");
        if (reusedAuthorSession) throw new Error("Reviewer reused the author session.");
        if (reusedReviewerSession) throw new Error("Reviewers attempted to reuse one another's session.");
        if (result.exitCode !== 0) throw new Error(result.blockedReason ?? role.label + " exited with code " + result.exitCode + ".");
        const parsed = asTeamVerdict(result.reply);
        return { ...parsed, findings: parsed.findings.map(finding => ({ ...finding, roleId: role.id })) };
      },
      timeoutMs: 30 * 60_000
    });
    const current = await isCurrent();
    const completed: ReviewTeamRun = {
      ...run,
      ...(request.runId ? { outerRunId: request.runId } : {}),
      ...(current ? {} : { status: "cancelled" as const, decision: "incomplete" as const })
    };
    await persistTeamRun(this.root, task.id, this.config, completed);
    this.activeController = null;
    return {
      reply: aggregateReply(completed),
      exitCode: 0,
      command: "mission-control review-team",
      rawLog: JSON.stringify(completed.roleResults),
      ...(Object.values(completed.roleResults).some(result => result?.status === "failed" && result.error.includes("author session")) && task.agentSessionId
        ? { sessionId: task.agentSessionId } : {}),
      ...(completed.status === "cancelled" ? { blockedReason: "The candidate changed during specialist review." } : {})
    };
  }
}

export async function createReviewTeamRunner(options: {
  root: string;
  config: ReviewTeamConfig;
  fallbackRunner: AgentRunner;
  task?: HarnessTask;
  snapshot?: ReviewTeamCandidate;
  fallbackRoute: { toolId: ToolId; modelPoolId: ModelPoolId };
  injectedRunner?: AgentRunner;
}): Promise<ReviewTeamRunner> {
  const runners: AgentRunner[] = [];
  for (const role of options.config.roles) {
    if (role.model.toolId !== options.fallbackRoute.toolId || role.model.modelPoolId !== options.fallbackRoute.modelPoolId) {
      throw new Error("The review team model differs from the approved outer reviewer route. Preview the team again.");
    }
    if (options.injectedRunner) {
      runners.push(options.injectedRunner);
      continue;
    }
    const route = role.model;
    const launch = await resolveLaunchByIds(options.root, route.toolId, route.modelPoolId);
    if (!launch || launch.pool.displayName !== route.name || (route.identity && route.identity !== routeIdentity(launch.pool))) {
      throw new Error("The configured model for " + role.label + " changed. Preview the review team again.");
    }
    runners.push(await createRunnerForRouting(options.root, { toolId: route.toolId, modelPoolId: route.modelPoolId }, {
      stepContext: { stepKind: "review", mode: "plan", reviewer: true }
    }));
  }
  if (!options.snapshot) throw new Error("The candidate snapshot is unavailable for specialist review.");
  if (options.snapshot.diffTruncated || !options.snapshot.diff.trim()) {
    throw new Error("The candidate diff is incomplete. Specialist review cannot start.");
  }
  const task = options.task ? await getTask(options.root, options.task.id) : undefined;
  const skillContent: ReviewTeamRunner["skillContent"] = {};
  for (const role of options.config.roles) {
    skillContent[role.id] = await Promise.all(role.skills.map(async id => {
      const skill = await readSkill(options.root, id);
      return "## Skill: " + id + "\n\n" + skill.content;
    }));
  }
  const candidate: ReviewTeamCandidate = {
    ...options.snapshot,
    evidence: JSON.stringify({
      ticket: task ? { title: task.title, description: task.description } : undefined,
      config: options.config,
      skillContent
    })
  };
  let reviewerAttempts = 2;
  let initialRoleResults: ReviewTeamDispatch["initialRoleResults"] = {};
  let retryDenied = false;
  if (task?.reviewTeamConfig?.version === options.config.version) {
    const snapshot = createReviewTeamSnapshot({
      ...candidate,
      evidence: candidate.evidence ?? ""
    });
    let runs = task.reviewTeamRuns ?? [];
    for (const previous of runs.filter(item => item.status === "running")) {
      const recovered = recoverReviewTeamRun(previous);
      await persistTeamRun(options.root, task.id, options.config, { ...previous, ...recovered });
    }
    if (runs.some(item => item.status === "running")) runs = (await getTask(options.root, task.id))?.reviewTeamRuns ?? runs;
    const latest = runs.at(-1);
    const previous = latest?.status === "incomplete" && latest.configVersion === options.config.version &&
      latest.snapshot.inputHash === snapshot.inputHash ? latest : undefined;
    if (previous) {
      const project = task.projectId ? await getProject(options.root, task.projectId) : undefined;
      const budget = task.executionBudget;
      const policy = budget?.policy ?? project?.executionBudget;
      const consumed = budget?.attempts ?? 0;
      const total = policy?.attempts;
      reviewerAttempts = 0;
      initialRoleResults = {};
      for (const role of options.config.roles) {
        const result = previous.roleResults[role.id];
        if (result?.status === "completed" && result.inputHash === snapshot.inputHash && result.verdict.decision !== "incomplete") {
          initialRoleResults[role.id] = result;
          continue;
        }
        if (result && (result.status === "failed" || result.status === "interrupted")) {
          const roleCost = role.estimatedCost;
          const estimatedUsd = roleCost.rates ? (roleCost.rates.input * 10_000 + roleCost.rates.output * 1_000) / 1_000_000 : undefined;
          const meteredBudgetAvailable = policy?.meteredUsd === undefined || roleCost.billing !== "metered" ||
            (estimatedUsd !== undefined && policy.meteredUsd - (budget?.meteredUsd ?? 0) >= estimatedUsd);
          initialRoleResults[role.id] = result;
          if (meteredBudgetAvailable && canRetryReviewRole(result, snapshot.inputHash, consumed, total)) reviewerAttempts += 1;
          else retryDenied = true;
          continue;
        }
        reviewerAttempts += 1;
      }
    }
  }
  if (retryDenied) reviewerAttempts = 0;
  return new ReviewTeamRunner(options.root, options.config, runners.length ? runners : [options.fallbackRunner], candidate, {
    reviewerAttempts,
    initialRoleResults
  }, skillContent);
}
