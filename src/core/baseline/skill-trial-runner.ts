import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { ensureHarnessRepository } from "../bootstrap/repository.ts";
import { approveIsolation, readIsolation } from "../agents/isolation/policy.ts";
import { resolveOperationLaunch } from "../agents/config/operation-launch.ts";
import { modelNameOf } from "../agents/config/pool-equivalence.ts";
import { createAgentRunner } from "../../runners/index.ts";
import { createTask } from "../tasks/create.ts";
import type { TrialContext, TrialExecutor } from "./skill-evaluation.ts";

export async function createSkillTrialRunner(root: string, projectId: string): Promise<{
  model: string; effort: string; execute: TrialExecutor
}> {
  const isolation = await readIsolation(root, projectId);
  if (!isolation) throw Error("Approved project isolation is required.");
  const approved = isolation;
  const launch = await resolveOperationLaunch(root, "skill-evaluation");
  const runner = createAgentRunner(launch.tool.id, launch, { stepContext: { stepKind: "agent_turn", mode: "plan" } });
  async function execute(context: Omit<TrialContext, "cases">, skill: string, example: Pick<TrialContext["cases"][number], "id" | "prompt">, signal: AbortSignal): Promise<{ caseId: string; reply: string; elapsedMs: number; cost: number | null; complete: boolean }> {
    signal.throwIfAborted();
    if (context.projectId !== projectId || context.isolation !== approved.digest) throw Error("Isolation changed.");
    if (context.model !== modelNameOf(launch.pool) || context.effort !== (launch.effort ?? "medium"))
      throw Error("The resolved model or effort configuration changed.");
    const temp = await mkdtemp(path.join(os.tmpdir(), "mc-skill-trial-"));
    const abort = () => runner.abort();
    try {
      await ensureHarnessRepository(temp);
      const workspace = path.join(temp, "workspace");
      await mkdir(workspace, { recursive: true });
      execFileSync("git", ["init", "--quiet", workspace], { stdio: "ignore" });
      await writeFile(path.join(workspace, "prompt.md"), example.prompt, { mode: 0o600 });
      execFileSync("git", ["-C", workspace, "-c", "user.name=Mission Control Evaluation", "-c",
        "user.email=evaluation@localhost", "add", "prompt.md"], { stdio: "ignore" });
      execFileSync("git", ["-C", workspace, "-c", "user.name=Mission Control Evaluation", "-c",
        "user.email=evaluation@localhost", "commit", "--quiet", "-m", "Evaluation fixture"], { stdio: "ignore" });
      await import("node:fs/promises").then(({ chmod }) => chmod(path.join(workspace, "prompt.md"), 0o400));
      await approveIsolation(temp, projectId, approved.policy, approved.digest, null);
      const created = await createTask(temp, {
        title: "Held out skill evaluation " + example.id,
        description: "Prepare a plan for the supplied case. Do not edit files or access external services.",
        workflowId: "code-feature", projectId, source: "manual", repoPath: workspace
      }, { exactWorkflow: true, skipCapture: true });
      const task = { ...created, ...(launch.effort ? { effort: launch.effort } : {}) };
      const started = Date.now();
      let cost: number | null = null;
      if ((await readIsolation(root, projectId))?.digest !== approved.digest) throw Error("Isolation changed.");
      signal.throwIfAborted();
      signal.addEventListener("abort", abort, { once: true });
      const result = await runner.runTurn({
        mode: "plan", task, cwd: workspace, turnNumber: 1, harnessRoot: temp,
        prompt: ["This is a read-only evaluation in a disposable, isolated workspace.",
          "Follow the candidate skill instructions and answer the task. Do not call tools, edit, publish, or access external resources.",
          "Task: " + example.prompt, "Skill instructions follow.", skill].join("\n\n"),
        onEvent: event => {
          if (event.type !== "usage" || typeof event.costUsd !== "number" || !Number.isFinite(event.costUsd) || event.costUsd < 0) return;
          cost = event.usageMode === "cumulative" ? Math.max(cost ?? 0, event.costUsd) : (cost ?? 0) + event.costUsd;
        }
      });
      signal.throwIfAborted();
      if (result.exitCode !== 0 || !result.reply) throw Error(result.blockedReason ?? "Model trial incomplete.");
      return { caseId: example.id, reply: result.reply, elapsedMs: Date.now() - started, cost, complete: true };
    } finally {
      signal.removeEventListener("abort", abort);
      await rm(temp, { recursive: true, force: true });
    }
  }
  return { model: modelNameOf(launch.pool), effort: launch.effort ?? "medium", execute };
}
