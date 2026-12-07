import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { listAllRuns } from "../src/core/tasks/runs.ts";
import { approveTask, createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { loadWorkflow, resetWorkflowCache } from "../src/core/workflows/index.ts";
import { prepareStepWorkspace } from "../src/core/worktrees/worktrees.ts";
import { processNextApprovedTask, runTaskTurn } from "../src/daemon/processor.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot, execFileAsync } from "./helpers/workflow-daemon-helpers.ts";
import { rmRoot } from "./helpers/rm-root.ts";

describe("implementation worktree", () => {
  let root: string;
  let repo: string;

  async function git(cwd: string, ...args: string[]): Promise<string> {
    return (await execFileAsync("git", args, { cwd })).stdout.trim();
  }

  beforeEach(async () => {
    root = await createWorkflowDaemonRoot();
    repo = path.join(root, "repo");
    const remote = path.join(root, "origin.git");
    await mkdir(repo);
    await git(repo, "init", "-b", "main");
    await git(repo, "config", "user.name", "Harness Test");
    await git(repo, "config", "user.email", "harness@example.test");
    await git(repo, "commit", "--allow-empty", "-m", "Initial commit");
    await git(root, "init", "--bare", remote);
    await git(repo, "remote", "add", "origin", remote);
    await git(repo, "push", "-u", "origin", "main");
    await writeFile(path.join(root, "workflows", "implement-only.yml"), [
      "id: implement-only",
      "name: Implement only",
      "initial: implement",
      "defaults: { agents: { author: claude, reviewer: codex } }",
      "steps:",
      "  implement: { kind: agent_turn, agent: author, modifies_repo: true, approval: required, next: done }",
      "  done: { kind: terminal, agent: none, approval: none }",
      ""
    ].join("\n"));
    resetWorkflowCache(root);
  });

  afterEach(async () => {
    await rmRoot(root);
  });

  async function approvedWorktree(commitsBehind = 0) {
    const workflowId = "implement-only";
    const task = await createTask(root, {
      title: "Implement a change", description: "Edit the repo.", source: "manual", workflowId,
      repoPath: repo, links: [], targets: [{ raw: repo, path: repo, kind: "directory" }]
    });
    await approveTask(root, task.id);
    const prepared = await updateTask(root, task.id, (current) => ({ ...current, turnCount: 1 }));
    const workflow = await loadWorkflow(root, workflowId);
    const workspace = await prepareStepWorkspace(prepared, workflow.steps["implement"]!, { harnessRoot: root });
    const startingHead = await git(workspace.cwd, "rev-parse", "HEAD");
    for (let commit = 0; commit < commitsBehind; commit += 1) {
      await writeFile(path.join(repo, "base.txt"), `Update ${commit + 1}\n`);
      await git(repo, "add", "base.txt");
      await git(repo, "commit", "-m", `Base update ${commit + 1}`);
    }
    await git(repo, "push", "origin", "main");
    const base = await git(repo, "rev-parse", "HEAD");
    return { task, workspace, startingHead, base };
  }

  it("fast-forwards a clean branch nine commits behind before recording the author baseline", async () => {
    const { task, workspace, startingHead, base } = await approvedWorktree(9);
    const runner = new DeterministicAgentRunner("claude");
    runner.setReplies(['{"outcome":"failure","text":"Stop after verifying the baseline."}']);

    await runTaskTurn(root, task.id, { runner, wait: true });

    const [run] = await listAllRuns(root);
    expect(run?.authorBaseline?.revision).toBe(base);
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(base);
    expect(base).not.toBe(startingHead);
    expect(await readFile(path.join(workspace.cwd, "base.txt"), "utf8")).toBe("Update 9\n");
    expect(await git(workspace.cwd, "branch", "--show-current")).toBe(workspace.branch);
  });

  it("loads refreshed checkout guidance into the task prompt with matching scopes", async () => {
    await mkdir(path.join(repo, ".claude/rules"), { recursive: true });
    await mkdir(path.join(repo, ".agents/skills/ui"), { recursive: true });
    await mkdir(path.join(repo, "src/ui"), { recursive: true });
    await writeFile(path.join(repo, "AGENTS.md"), "Repository instructions.");
    await writeFile(path.join(repo, "CONTRIBUTING.md"), "Contribution checks.");
    await writeFile(path.join(repo, ".claude/rules/ui.md"), "---\npaths:\n  - src/ui/**\n---\nUI scoped rule.");
    await writeFile(path.join(repo, ".claude/rules/server.md"), "---\npaths: [src/server/**]\n---\nServer only.");
    await writeFile(path.join(repo, ".agents/skills/ui/SKILL.md"), "UI skill body.");
    await writeFile(path.join(repo, "src/ui/app.tsx"), "export {};");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "Add repo guidance");
    await git(repo, "push", "origin", "main");
    const task = await createTask(root, {
      title: "Edit UI", description: "Update the app.", source: "manual", workflowId: "implement-only",
      repoPath: repo, links: [], targets: [{ raw: "src/ui/app.tsx", path: path.join(repo, "src/ui/app.tsx"), kind: "file" }]
    });
    await approveTask(root, task.id);
    const runner = new DeterministicAgentRunner("claude");
    runner.setReplies(['{"outcome":"failure","text":"Stop after checking prompt."}']);
    const runTurn = vi.spyOn(runner, "runTurn");

    await runTaskTurn(root, task.id, { runner, wait: true });

    const prompt = runTurn.mock.calls[0]?.[0].prompt ?? "";
    expect(prompt).toContain("AGENTS.md (instructions, repository)");
    expect(prompt).toContain("CONTRIBUTING.md (contribution, repository)");
    expect(prompt).toContain(".claude/rules/ui.md (rule, path-pattern: src/ui/**)");
    expect(prompt).toContain("UI scoped rule.");
    expect(prompt).toContain("UI skill body.");
    expect(prompt).not.toContain("Server only.");
  });

  it("selects scoped guidance from the approved plan path for repository-level tasks", async () => {
    await mkdir(path.join(repo, ".github/instructions"), { recursive: true });
    await writeFile(
      path.join(repo, ".github/instructions/ui.instructions.md"),
      "---\napplyTo: src/ui/**\n---\nUse the UI component conventions.",
      "utf8"
    );
    await git(repo, "add", ".github/instructions/ui.instructions.md");
    await git(repo, "commit", "-m", "Add UI guidance");
    await git(repo, "push", "origin", "main");
    const task = await createTask(root, {
      title: "Update repository UI",
      description: "Implement the approved plan.",
      source: "manual",
      workflowId: "implement-only",
      repoPath: repo,
      links: [],
      targets: [{ raw: repo, path: repo, kind: "directory" }]
    });
    await approveTask(root, task.id);
    const approvedAt = new Date().toISOString();
    await updateTask(root, task.id, (current) => ({
      ...current,
      workflowRun: {
        ...current.workflowRun!,
        planArtifacts: [{
          version: 1,
          content: "Update `src/ui/button.tsx` to follow the component conventions.",
          runId: "plan-run",
          stepId: "plan",
          createdAt: approvedAt,
          references: []
        }],
        planDecision: {
          version: 1,
          policyRevision: 1,
          reason: "The implementation path is clear.",
          openDecision: null,
          status: "approved",
          createdAt: approvedAt,
          resolvedAt: approvedAt
        }
      }
    }));
    const runner = new DeterministicAgentRunner("claude");
    runner.setReplies(['{"outcome":"failure","text":"Stop after checking prompt."}']);
    const runTurn = vi.spyOn(runner, "runTurn");

    await runTaskTurn(root, task.id, { runner, wait: true });

    expect(runTurn.mock.calls[0]?.[0].prompt).toContain("Use the UI component conventions.");
    expect(runTurn.mock.calls[0]?.[0].prompt).toContain("src/ui/**");
  });

  it.each(["dirty", "diverged"])("preserves a %s task worktree", async (state) => {
    const { task, workspace } = await approvedWorktree(1);
    const localFile = path.join(workspace.cwd, "task.txt");
    await writeFile(localFile, "Unpublished work\n");
    if (state === "diverged") {
      await git(workspace.cwd, "add", "task.txt");
      await git(workspace.cwd, "commit", "-m", "Unpublished change");
    }
    const taskHead = await git(workspace.cwd, "rev-parse", "HEAD");
    const runner = new DeterministicAgentRunner("claude");
    runner.setReplies(['{"outcome":"failure","text":"Stop after verifying the baseline."}']);

    await runTaskTurn(root, task.id, { runner, wait: true });

    const [run] = await listAllRuns(root);
    expect(run?.authorBaseline?.revision).toBe(taskHead);
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(taskHead);
    expect(await readFile(localFile, "utf8")).toBe("Unpublished work\n");
  });

  it("blocks before dispatch if Git cannot lock the worktree metadata", async () => {
    const { task, workspace, startingHead } = await approvedWorktree(1);
    const lock = await git(workspace.cwd, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
    await writeFile(lock, "");
    const runner = new DeterministicAgentRunner("claude");
    const execute = vi.spyOn(runner, "runTurn");

    const result = await runTaskTurn(root, task.id, { runner, wait: true });

    expect(result?.execution).toBe("blocked");
    expect((await getTask(root, task.id))?.blockedReason).toMatch(/fast-forward[\s\S]*index\.lock/i);
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(startingHead);
    expect(execute).not.toHaveBeenCalled();
    expect(await processNextApprovedTask(root, { runner, wait: true })).toBeNull();
  });

  it("blocks before dispatch if fetching origin cannot update the tracking ref", async () => {
    const { task, workspace, startingHead } = await approvedWorktree(1);
    await git(repo, "update-ref", "refs/remotes/origin/main", startingHead);
    const lock = await git(repo, "rev-parse", "--path-format=absolute", "--git-path", "refs/remotes/origin/main.lock");
    await writeFile(lock, "");
    const runner = new DeterministicAgentRunner("claude");
    const execute = vi.spyOn(runner, "runTurn");

    const result = await runTaskTurn(root, task.id, { runner, wait: true });

    expect(result?.execution).toBe("blocked");
    expect((await getTask(root, task.id))?.blockedReason).toMatch(/fetch[\s\S]*main\.lock/i);
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(startingHead);
    expect(execute).not.toHaveBeenCalled();
    expect(await processNextApprovedTask(root, { runner, wait: true })).toBeNull();
  });

  it("keeps a reported Git metadata error visible and queues no retry", async () => {
    const { task } = await approvedWorktree();
    const runner = new DeterministicAgentRunner("claude");
    const blocker = "fatal: Unable to create '/repo/.git/worktrees/task/index.lock': Operation not permitted";
    runner.setReplies([blocker]);

    const result = await runTaskTurn(root, task.id, { runner, wait: true });

    expect(result?.execution).toBe("blocked");
    expect((await getTask(root, task.id))?.blockedReason).toContain(blocker);
    expect(await processNextApprovedTask(root, { runner, wait: true })).toBeNull();
    expect(await listAllRuns(root)).toMatchObject([{ status: "blocked", blockedReason: blocker }]);
  });
});
