import { catalogFacts } from "../agents/assessment.ts";
import { loadAgentConfig } from "../agents/config/store.ts";
import { buildIntakeCorrectionPrompt, buildIntakePrompt } from "./prompts.ts";
import { parseAndValidateIntakeReply, type IntakeAgentOutput } from "./schema.ts";
import { intakeTimestamp } from "./session.ts";
import { resolveWorkspaceFromText } from "../paths/targets.ts";
import { resolveGitTopLevel, type ProjectRecord } from "../projects/registry.ts";
import type { HarnessTarget, HarnessTask, IntakeScope, IntakeSession, ToolId } from "../types.ts";
import { listWorkflowSummaries } from "../workflows/index.ts";
import { createOperationRunner } from "../../runners/operation-runner.ts";
import type { AgentRunner } from "../../runners/types.ts";

const INTAKE_OUTPUT_MAX_ATTEMPTS = 3;
const DEFAULT_INTAKE_TIMEOUT_MS = 5 * 60 * 1000;

export interface RunIntakeOptions {
  runner?: AgentRunner;
  intakeTimeoutMs?: number;
  scope?: IntakeScope;
  onActivity?: Parameters<AgentRunner["runTurn"]>[0]["onActivity"];
  onSessionId?: Parameters<AgentRunner["runTurn"]>[0]["onSessionId"];
}

export async function runValidatedIntakeAgentTurn(
  root: string,
  session: IntakeSession,
  options: RunIntakeOptions | undefined,
  project?: ProjectRecord
): Promise<{ output: IntakeAgentOutput; agent: ToolId; modelPoolId?: string; sessionId?: string }> {
  if (project && resolveGitTopLevel(project.repoPath) !== project.repoPath) {
    throw new Error(`Project "${project.name}" has no Git checkout at ${project.repoPath}. Update its repository path in Settings and retry.`);
  }
  const workspaceText = session.messages.map((message) => message.body).join("\n\n") || "harness intake";
  const workspace = project
    ? { cwd: project.repoPath, targets: projectRepoTargets(project) }
    : await resolveWorkspaceFromText(workspaceText, { fallbackRoot: root, harnessRoot: root });
  const { runner, modelPoolId, effort } = await createOperationRunner(root, "intake", {
    ...(options?.runner ? { runner: options.runner } : {}),
    cwd: workspace.cwd
  });
  const agent = runner.agent;
  const [workflows, config] = await Promise.all([listWorkflowSummaries(root), loadAgentConfig(root)]);
  const currentWorkflows = workflows.filter(workflow => !workflow.supersededBy);
  const workflowIds = new Set(workflows.map((workflow) => workflow.id));
  const timestamp = intakeTimestamp();
  const stubTask: HarnessTask = {
    id: crypto.randomUUID(),
    title: "Harness intake",
    description: "Harness intake validation",
    agent,
    ...(effort ? { effort } : {}),
    source: "intake",
    links: [],
    targets: workspace.targets,
    messages: [],
    createdAt: timestamp,
    updatedAt: timestamp
  };

  let lastErrors: string[] = [];
  let sessionId = session.agent === agent && session.agentSessionModelPool === modelPoolId
    ? session.agentSessionId : undefined;

  for (let attempt = 1; attempt <= INTAKE_OUTPUT_MAX_ATTEMPTS; attempt++) {
    const agentTurns = session.messages.filter((message) => message.author === "agent").length + attempt - 1;
    const prompt =
      attempt === 1
        ? buildIntakePrompt(session, currentWorkflows, {
          catalog: catalogFacts(config),
          scope: session.scope,
          cwd: workspace.cwd,
          ...(project ? { project } : {})
        })
        : buildIntakeCorrectionPrompt(lastErrors);

    const result = await runAgentTurnWithTimeout(
      runner,
      {
        mode: "classify",
        task: stubTask,
        prompt,
        cwd: workspace.cwd,
        turnNumber: agentTurns + 1,
        ...(options?.onActivity ? { onActivity: options.onActivity } : {}),
        ...(options?.onSessionId ? { onSessionId: options.onSessionId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {})
      },
      options?.intakeTimeoutMs ?? DEFAULT_INTAKE_TIMEOUT_MS
    );

    if (result.exitCode !== 0) {
      throw new Error(result.blockedReason || `Intake agent "${agent}" exited with code ${result.exitCode}.`);
    }
    sessionId = result.sessionId ?? sessionId;
    const rawReply = result.reply.trim();
    if (!rawReply) {
      lastErrors = ["Response was empty."];
      continue;
    }

    const validation = parseAndValidateIntakeReply(rawReply, workflowIds);
    if (validation.ok) {
      return {
        output: validation.output, agent,
        ...(modelPoolId ? { modelPoolId } : {}),
        ...(sessionId !== undefined ? { sessionId } : {})
      };
    }

    lastErrors = validation.errors;
  }

  throw new Error(`Intake agent returned invalid output: ${lastErrors.join("; ")}`);
}

function projectRepoTargets(project: ProjectRecord): HarnessTarget[] {
  return [{ raw: `@${project.repoPath}`, path: project.repoPath, kind: "directory" }];
}

async function runAgentTurnWithTimeout(
  runner: AgentRunner,
  request: Parameters<AgentRunner["runTurn"]>[0],
  timeoutMs: number
): ReturnType<AgentRunner["runTurn"]> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      runner.runTurn(request),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          runner.abort();
          reject(new Error(`Intake classification timed out after ${Math.round(timeoutMs / 1000)} seconds.`));
        }, timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
