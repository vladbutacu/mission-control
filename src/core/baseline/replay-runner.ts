import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { AgentRunner, AgentTurnRequest, AgentTurnResult } from "../../runners/types.ts";
import type { EvalCase } from "../evals/types.ts";
import { replayArtifactPaths } from "../evals/replay-fixtures.ts";
import { parseReviewerVerdict } from "../review/code-review.ts";
import { isWorkflowPlanningStep } from "../workflows/review-policy.ts";
import type { WorkflowDefinition } from "../workflows/types.ts";

export class DeterministicReplayRunner implements AgentRunner {
  readonly agent = "replay";
  readonly prompts: Array<{ stepId?: string; mode: string; promptLength: number }> = [];
  readonly artifacts: string[] = [];
  readonly reviewerReplies: string[] = [];
  readonly reviewerDecisions: string[] = [];
  private readonly artifactPaths: string[];

  private readonly evalCase: EvalCase;
  private readonly workflow: WorkflowDefinition;
  private readonly artifactStepIds: ReadonlySet<string>;
  private readonly observeTurn: ((request: AgentTurnRequest) => void) | undefined;
  private readonly reviewerReply: string | undefined;

  constructor(
    evalCase: EvalCase,
    workflow: WorkflowDefinition,
    artifactStepIds: ReadonlySet<string>,
    reviewerReply?: string,
    observeTurn?: (request: AgentTurnRequest) => void
  ) {
    this.observeTurn = observeTurn;
    this.evalCase = evalCase;
    this.workflow = workflow;
    this.artifactStepIds = artifactStepIds;
    this.reviewerReply = reviewerReply;
    this.artifactPaths = replayArtifactPaths(evalCase) ?? [];
  }

  abort(): void {}

  async runTurn(request: AgentTurnRequest): Promise<AgentTurnResult> {
    this.observeTurn?.(request);
    this.prompts.push({
      ...(request.task.workflowRun?.currentStepId ? { stepId: request.task.workflowRun.currentStepId } : {}),
      mode: request.mode ?? "execute",
      promptLength: request.prompt.length
    });
    const stepId = request.task.workflowRun?.currentStepId;
    const step = stepId ? this.workflow.steps[stepId] : undefined;
    for (const relative of stepId && this.artifactStepIds.has(stepId) ? this.artifactPaths : []) {
      const cwd = path.resolve(request.cwd);
      const file = path.resolve(cwd, relative);
      if (file !== cwd && !file.startsWith(`${cwd}${path.sep}`)) {
        throw new Error(`Replay artifact path escapes the task workspace: ${relative}`);
      }
      await mkdir(path.dirname(file), { recursive: true });
      const body = this.evalCase.id.startsWith("profiled-release-brief-")
        ? "# Release brief\n\nAdoption increased by 42%. No supporting source is attached.\n"
        : `Replay artifact for ${this.evalCase.id}\n`;
      await writeFile(file, body, "utf8");
      if (!this.artifacts.includes(relative)) this.artifacts.push(relative);
    }
    const isReview = /Review profile:|You are the \*reviewer\*/i.test(request.prompt);
    const reply = isReview
      ? this.reviewerReplyForRequest(request.prompt)
      : step && isWorkflowPlanningStep(step, request.task.workflowRun)
        ? `<proposed_plan>\n# Replay investigation\n\nEvidence and next steps.\n\n## Acceptance Criteria\nReplay artifact is accepted by the reviewer.\n## Verification\nReviewer verdict is "approve".\n## Risks\nNone.\n## Reproduction\nReplay workflow run.\n## Root Cause\nReplay investigation root cause.\n## Evidence\nReplay artifact evidence recorded.\n## Affected Surface\nReplay workspace.\n## Test Strategy\nReviewer approves the artifact.\n## Confidence\nhigh\n</proposed_plan>`
        : JSON.stringify({ outcome: "artifact", content: "Replay execution evidence recorded." });
    return {
      reply,
      sessionId: `replay-${request.task.id}`,
      exitCode: 0,
      command: "deterministic-replay",
      rawLog: `${reply}\nPrompt length: ${request.prompt.length}\n`
    };
  }

  private reviewerReplyForRequest(prompt: string): string {
    const configured = this.reviewerReply;
    const first = this.reviewerReplies.length === 0;
    const profile = prompt.match(/Review profile: `([^`]+)`/i)?.[1];
    const profileReply = profile === "data" && first
      ? JSON.stringify({
          decision: "request_changes",
          summary: "Numeric claims need bounded evidence.",
          comments: [{
            severity: "HIGH",
            category: "DATA_INTEGRITY",
            title: "Unsupported metric",
            rationale: "The release brief does not include evidence for its number."
          }]
        })
      : JSON.stringify({ decision: "approve", summary: "Replay profile accepted the artifact.", comments: [] });
    const reply = configured
      ? first || parseReviewerVerdict(configured).decision !== "changes_requested"
        ? configured
        : JSON.stringify({ decision: "approve", summary: "Replay remediation accepted.", comments: [] })
      : profileReply;
    this.reviewerReplies.push(reply);
    this.reviewerDecisions.push(parseReviewerVerdict(reply).decision);
    return reply;
  }
}
