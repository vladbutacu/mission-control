import { mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as authorAttempts from "../src/daemon/author-attempt.ts";
import { retryPreview } from "../src/daemon/retry-edits.ts";
import { createRun, listAllRuns, updateRun } from "../src/core/tasks/runs.ts";
import { approveTask, createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { loadWorkflow, resetWorkflowCache } from "../src/core/workflows/index.ts";
import { prepareDependencies } from "../src/core/worktrees/dependencies.ts";
import { prepareStepWorkspace } from "../src/core/worktrees/worktrees.ts";
import { processNextApprovedTask, resumeTask, runTaskTurn } from "../src/daemon/processor.ts";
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

  it.each(["install", "hook", "broken lock"])("prepares npm before author dispatch with %s", async (mode) => {
    const pkg = { name: "fixture", version: "1.0.0", dependencies: { local: "file:local" } };
    await mkdir(path.join(repo, "local"));
    await writeFile(path.join(repo, "local/package.json"), '{"name":"local","version":"1.0.0"}');
    await writeFile(path.join(repo, "package.json"), JSON.stringify(pkg));
    await writeFile(path.join(repo, ".gitignore"), "node_modules/\n");
    await writeFile(path.join(repo, "package-lock.json"), mode === "install" ? JSON.stringify({
      name: "fixture", version: "1.0.0", lockfileVersion: 3,
      packages: { "": pkg, local: { version: "1.0.0" }, "node_modules/local": { resolved: "local", link: true } }
    }) : "invalid");
    if (mode === "hook") {
      await mkdir(path.join(repo, ".harness"));
      await writeFile(path.join(repo, ".harness/hooks.yml"),
        "hooks:\n  - event: on_turn_start\n    command: mkdir -p node_modules/local && cp local/package.json node_modules/local/\n");
    }
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "Add npm fixture");
    const { task, workspace } = await approvedWorktree();
    const runner = new DeterministicAgentRunner("codex");
    const execute = vi.spyOn(runner, "runTurn").mockImplementation(async (request) => {
      const manifest = await readFile(path.join(request.cwd, "node_modules/local/package.json"), "utf8");
      expect(JSON.parse(manifest).name).toBe("local");
      return { exitCode: 0, reply: '{"outcome":"failure","text":"Stop after setup."}', rawLog: "", command: "fixture" };
    });
    await runTaskTurn(root, task.id, { runner, wait: true });
    if (mode === "broken lock") {
      expect(execute).not.toHaveBeenCalled();
      expect((await getTask(root, task.id))?.blockedReason).toMatch(/npm|package-lock/i);
    } else {
      expect(execute).toHaveBeenCalledOnce();
      if (mode === "install") {
        const log = vi.fn(async (_line: string) => {});
        await prepareDependencies(workspace.cwd, log);
        expect(log).toHaveBeenCalledWith("Reusing dependencies for package.json");
      }
      expect(await git(workspace.cwd, "status", "--porcelain")).toBe("");
      await expect(readFile(path.join(repo, "node_modules/local/package.json"))).rejects.toMatchObject({ code: "ENOENT" });
    }
  });

  it("preserves existing installs and blocks dependency links outside the worktree", async () => {
    await writeFile(path.join(repo, "package.json"), "{}");
    await writeFile(path.join(repo, "package-lock.json"), "invalid");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "Add dependency inputs");
    await git(repo, "push", "origin", "main");
    const { workspace } = await approvedWorktree();
    const modules = path.join(workspace.cwd, "node_modules");
    await mkdir(modules);
    await writeFile(path.join(modules, "keep"), "existing");
    const log = vi.fn(async () => {});
    await prepareDependencies(workspace.cwd, log);
    expect(await readFile(path.join(modules, "keep"), "utf8")).toBe("existing");
    await rm(modules, { recursive: true });
    await symlink(repo, modules);
    await expect(prepareDependencies(workspace.cwd, log)).rejects.toThrow(/outside the worktree/);
  });

  function editingRunner(agent: string, paths: string[]) {
    const runner = new DeterministicAgentRunner(agent);
    runner.setReplies([JSON.stringify({ outcome: "submit", files: paths, content: "Updated the task file." })]);
    const respond = runner.runTurn.bind(runner);
    const execute = vi.spyOn(runner, "runTurn").mockImplementation(async (request) => {
      await writeFile(path.join(request.cwd, "task file.txt"), "Ready for review\n");
      return respond(request);
    });
    return { runner, execute };
  }

  it.each(["claude", "codex", "grok", "opencode", "kiro", "cursor"])("publishes a checked edit from %s without agent Git access", async (agent) => {
    const { task, workspace } = await approvedWorktree();
    const { runner, execute } = editingRunner(agent, ["task file.txt"]);
    await runTaskTurn(root, task.id, { runner, wait: true });
    const completed = await getTask(root, task.id);
    expect(completed?.validatedAuthorRevision?.branch, completed?.blockedReason).toBe(workspace.branch);
    expect(execute.mock.calls[0]?.[0].prompt).toContain('"outcome":"submit"');
    expect(await git(path.join(root, "origin.git"), "show", workspace.branch + ":task file.txt")).toBe("Ready for review");
    expect(await git(workspace.cwd, "status", "--porcelain")).toBe("");
    expect(await git(workspace.cwd, "log", "-1", "--format=%(trailers:key=Signed-off-by)")).toBe("");
  });

  it("adds the repository's Git identity as a DCO sign-off on the published commit", async () => {
    await git(repo, "config", "--local", "missioncontrol.signoff", "true");
    const { task, workspace } = await approvedWorktree();
    const { runner } = editingRunner("codex", ["task file.txt"]);
    await runTaskTurn(root, task.id, { runner, wait: true });
    const commit = await git(path.join(root, "origin.git"), "log", "-1",
      "--format=%an <%ae>%n%(trailers:key=Signed-off-by)", workspace.branch!);
    expect(commit).toBe("Harness Test <harness@example.test>\nSigned-off-by: Harness Test <harness@example.test>");
  });

  it.each([
    ["prior edit", /existing workspace edits/i],
    ["unlisted edit", /unrelated edits/i]
  ] as const)("blocks submission for %s", async (scenario, reason) => {
    const { task, workspace, startingHead } = await approvedWorktree();
    if (scenario === "prior edit") await writeFile(path.join(workspace.cwd, "task file.txt"), "Operator work");
    const { runner } = editingRunner("claude", [scenario === "unlisted edit" ? "." : "task file.txt"]);
    await runTaskTurn(root, task.id, { runner, wait: true });
    const blocked = await getTask(root, task.id);
    expect(blocked?.blockedReason).toMatch(reason);
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(startingHead);
    expect(await git(repo, "ls-remote", "origin", "refs/heads/" + workspace.branch)).toBe("");
  });

  it("keeps the daemon and duplicate clicks from claiming a reviewed retry while preparing the baseline", async () => {
    const { task, workspace } = await approvedWorktree();
    const first = new DeterministicAgentRunner("codex");
    vi.spyOn(first, "runTurn").mockImplementation(async () => {
      await writeFile(path.join(workspace.cwd, "draft.txt"), "preserve me");
      return { exitCode: 0, reply: '{"outcome":"failure","text":"needs retry"}', rawLog: "", command: "fixture" };
    });
    await runTaskTurn(root, task.id, { runner: first, wait: true });
    const reason = "Mechanical checks failed (1 of 1).\n### Tests\nExit code: 1\nCommand: npm test\n\nFAIL retry-test";
    await updateTask(root, task.id, current => ({ ...current, blockedReason: reason }));
    const preview = (await retryPreview(root, task.id))!;
    const daemon = new DeterministicAgentRunner("codex");
    daemon.setReplies(['{"outcome":"failure","text":"unreviewed launch"}']);
    const background = vi.spyOn(daemon, "runTurn");
    const retry = new DeterministicAgentRunner("claude");
    retry.setReplies(['{"outcome":"submit","files":["draft.txt"],"content":"Done."}']);
    const reviewed = vi.spyOn(retry, "runTurn");
    const begin = authorAttempts.beginAuthorAttempt;
    const prepare = vi.spyOn(authorAttempts, "beginAuthorAttempt").mockImplementationOnce(async (...args) => {
      await processNextApprovedTask(root, { runner: daemon, wait: true });
      await resumeTask(root, task.id, { runner: daemon, wait: true, retryToken: preview.token });
      return begin(...args);
    });
    try {
      await resumeTask(root, task.id, { runner: retry, wait: true, retryToken: preview.token });
      expect(prepare).toHaveBeenCalled();
      expect(background).not.toHaveBeenCalled();
      expect(reviewed).toHaveBeenCalledOnce();
      expect(reviewed.mock.calls[0]?.[0].prompt).toContain("FAIL retry-test");
      expect(reviewed.mock.calls[0]?.[0].prompt).toContain("draft.txt");
      const updated = await getTask(root, task.id);
      expect(updated?.blockedReason).toBeUndefined();
      expect(updated?.validatedAuthorRevision?.branch).toBe(workspace.branch);
    } finally {
      prepare.mockRestore();
    }
  });

  it("counts reviewed retries from the same review even without a saved cycle marker", async () => {
    const { task, base } = await approvedWorktree();
    const review = await createRun(root, { taskId: task.id, taskTitle: task.title, agent: "codex",
      stepId: "review", status: "completed", startedAt: new Date().toISOString(), artifacts: [], reviewTargetRevision: base });
    await updateTask(root, task.id, current => ({
      ...current, resumeAttempts: 3, resumeAttemptsStepId: "implement",
      reviewRemediation: { authorStepId: "implement", reviewStepId: "review", reviewedRevision: base, findings: "Fix tests." },
      automatedReviewRevision: { runId: review.id, revision: base, decision: "changes_requested" }
    }));
    const runner = new DeterministicAgentRunner("codex");
    const execute = vi.spyOn(runner, "runTurn").mockImplementation(async ({ cwd }) => {
      await writeFile(path.join(cwd, "draft.txt"), "preserve");
      return { exitCode: 0, reply: '{"outcome":"failure","text":"Provider unavailable"}', rawLog: "", command: "fixture" };
    });
    const options = { runner, wait: true };
    await runTaskTurn(root, task.id, options);
    const retry = async () => resumeTask(root, task.id, { ...options, retryToken: (await retryPreview(root, task.id))!.token });
    for (const count of [1, 2, 3]) {
      await retry();
      expect((await getTask(root, task.id))?.resumeAttempts).toBe(count);
    }
    await updateTask(root, task.id, ({ resumeAttemptsReviewRunId: _marker, ...rest }) => rest);
    expect(await retry()).toBeNull();
    expect(execute).toHaveBeenCalledTimes(4);
  });

  it("resumes a legacy blocked attempt only with the reviewed tracked and untracked edits", async () => {
    await writeFile(path.join(repo, "tracked.txt"), "base");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "Tracked fixture");
    const { task, workspace } = await approvedWorktree();
    const first = new DeterministicAgentRunner("codex");
    vi.spyOn(first, "runTurn").mockImplementation(async ({ cwd }) => {
      await writeFile(path.join(cwd, "tracked.txt"), "unfinished");
      await writeFile(path.join(cwd, "new.txt"), "new");
      return { exitCode: 0, reply: '{"outcome":"failure","text":"index.lock denied"}', rawLog: "", command: "fixture" };
    });
    await runTaskTurn(root, task.id, { runner: first, wait: true });
    const failed = (await getTask(root, task.id))!;
    const run = (await listAllRuns(root)).find(r => r.id === failed.runId)!;
    const { branch, revision, remoteRevision } = run.authorBaseline!;
    await updateRun(root, run.id, { authorBaseline: { branch, revision, remoteRevision } });
    expect((await retryPreview(root, task.id))?.files).toHaveLength(2);
    const reason = "Mechanical checks failed (1 of 6).\n### Tests\nExit code: 1\nCommand: npm test\n\n" + "hint: noisy warning\n".repeat(220);
    await updateTask(root, task.id, current => ({ ...current, blockedReason: reason }));
    await writeFile(path.join(root, "data", "runs", run.id, "log.txt"),
      "private agent transcript\n[check] Tests: npm test\n FAIL  tests/fixture.test.ts\nError: bad result\n[check] Build: npm run build\nunrelated output");
    // A successful provider turn can exhaust followups without producing a commit.
    await updateRun(root, run.id, { status: "completed" });
    const preview = (await retryPreview(root, task.id))!;
    expect(preview.files.sort()).toEqual(["new.txt", "tracked.txt"]);
    const retry = new DeterministicAgentRunner("claude");
    retry.setReplies(['{"outcome":"submit","files":["tracked.txt","new.txt"],"content":"Finished."}']);
    const execute = vi.spyOn(retry, "runTurn");
    await expect(resumeTask(root, task.id, { runner: retry, wait: true })).rejects.toThrow(/review/i);
    await writeFile(path.join(workspace.cwd, "new.txt"), "revised");
    await expect(resumeTask(root, task.id, { runner: retry, wait: true, retryToken: preview.token })).rejects.toThrow(/review/i);
    expect(execute).not.toHaveBeenCalled();
    expect((await getTask(root, task.id))?.resumeAttempts).toBe(failed.resumeAttempts);
    await git(workspace.cwd, "add", "new.txt");
    await expect(retryPreview(root, task.id)).rejects.toThrow(/staged/i);
    await git(workspace.cwd, "restore", "--staged", "new.txt");
    const reviewed = (await retryPreview(root, task.id))!;
    await updateTask(root, task.id, current => ({ ...current, resumeAttempts: 3, resumeAttemptsStepId: "implement" }));
    await resumeTask(root, task.id, { runner: retry, wait: true, retryToken: reviewed.token });
    const completed = await getTask(root, task.id);
    expect(completed?.validatedAuthorRevision?.branch, completed?.blockedReason).toBe(branch);
    expect(execute.mock.calls[0]?.[0].prompt).toContain("tracked.txt");
    expect(execute.mock.calls[0]?.[0].prompt).toContain("tests/fixture.test.ts");
    expect(execute.mock.calls[0]?.[0].prompt).not.toMatch(/private agent transcript|unrelated output|noisy warning/);
    expect(await git(path.join(root, "origin.git"), "show", branch + ":new.txt")).toBe("revised");
    expect(await git(workspace.cwd, "show", "HEAD:tracked.txt")).toBe("unfinished");
    const dir = await git(workspace.cwd, "rev-parse", "--absolute-git-dir");
    const backup = JSON.parse(await readFile(path.join(dir, "retry-" + reviewed.token + ".json"), "utf8"));
    expect(backup.files.find((f: { path: string }) => f.path === "new.txt").text).toBe("revised");
  });

  it("lets the author repair failed checks before publishing the same attempt", async () => {
    const { task, workspace } = await approvedWorktree();
    await mkdir(path.join(repo, ".harness"));
    await writeFile(path.join(repo, ".harness/checks.yml"), "checks:\n  - name: required\n    command: node verify.mjs\n");
    await git(repo, "add", ".");
    await git(repo, "commit", "-m", "Require a check");
    await git(repo, "push", "origin", "main");
    const { runner } = editingRunner("claude", ["task file.txt"]);
    await runTaskTurn(root, task.id, { runner, wait: true });
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(await git(repo, "rev-parse", "HEAD"));
    expect(await git(repo, "ls-remote", "origin", "refs/heads/" + workspace.branch)).toBe("");
    const attempt = (await getTask(root, task.id))?.activeSteeringAttempt;
    expect(attempt?.repairReason).toContain("verify.mjs");
    const retry = new DeterministicAgentRunner("claude");
    retry.setReplies(['{"outcome":"submit","files":["task file.txt","verify.mjs"],"content":"Added the check."}']);
    const respond = retry.runTurn.bind(retry);
    vi.spyOn(retry, "runTurn").mockImplementation(async (request) => {
      await writeFile(path.join(request.cwd, "verify.mjs"),
        'import { readFileSync } from "node:fs"; if (!readFileSync("task file.txt", "utf8").includes("Ready")) process.exit(1);');
      return respond(request);
    });
    await runTaskTurn(root, task.id, { runner: retry, wait: true });
    expect((await getTask(root, task.id))?.validatedAuthorRevision?.checks).toContain("passed");
  });

  it("refuses to publish to a destination changed during the turn", async () => {
    const { task, workspace } = await approvedWorktree();
    const other = path.join(root, "other.git");
    await git(root, "init", "--bare", other);
    const { runner, execute } = editingRunner("claude", ["task file.txt"]);
    const edit = execute.getMockImplementation()!;
    execute.mockImplementation(async (request) => {
      await git(request.cwd, "remote", "set-url", "--push", "origin", other);
      return edit(request);
    });
    await runTaskTurn(root, task.id, { runner, wait: true });
    expect(await git(other, "branch", "--list")).toBe("");
    expect((await getTask(root, task.id))?.blockedReason).toMatch(/destination/i);
    expect(await git(workspace.cwd, "status", "--porcelain")).toContain("task file.txt");
  });

  it("withholds a commit changed by a hook after checks", async () => {
    const { task, workspace } = await approvedWorktree();
    await writeFile(path.join(repo, ".git/hooks/pre-commit"),
      '#!/bin/sh\necho changed > "task file.txt"\ngit add -- "task file.txt"\n', { mode: 0o755 });
    const { runner } = editingRunner("claude", ["task file.txt"]);
    await runTaskTurn(root, task.id, { runner, wait: true });
    expect(await git(repo, "ls-remote", "origin", "refs/heads/" + workspace.branch)).toBe("");
    expect((await getTask(root, task.id))?.blockedReason).toMatch(/changed/i);
  });

  it("retries a rejected push with the original checked commit", async () => {
    const { task, workspace } = await approvedWorktree();
    const hook = path.join(root, "origin.git/hooks/pre-receive");
    await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const { runner } = editingRunner("claude", ["task file.txt"]);
    await runTaskTurn(root, task.id, { runner, wait: true });
    const pending = (await getTask(root, task.id))?.pendingNativeHandoff;
    expect(pending?.revision).toBeTruthy();
    await rm(hook);
    const retry = new DeterministicAgentRunner("codex");
    retry.setReplies(['{"outcome":"submit","files":[],"content":"Retry push."}']);
    await resumeTask(root, task.id, { runner: retry, wait: true });
    const completed = await getTask(root, task.id);
    expect(completed?.validatedAuthorRevision?.revision, completed?.blockedReason).toBe(pending?.revision);
    expect(await git(workspace.cwd, "rev-parse", "HEAD")).toBe(pending?.revision);
    expect(completed?.pendingNativeHandoff).toBeUndefined();
  });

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

  it.each([0, 1])("blocks a locked worktree before dispatch when %i commits behind", async (behind) => {
    const { task, workspace, startingHead } = await approvedWorktree(behind);
    const lock = await git(workspace.cwd, "rev-parse", "--path-format=absolute", "--git-path", "index.lock");
    await writeFile(lock, "");
    const runner = new DeterministicAgentRunner("claude");
    const execute = vi.spyOn(runner, "runTurn");

    const result = await runTaskTurn(root, task.id, { runner, wait: true });

    expect(result?.execution).toBe("blocked");
    expect((await getTask(root, task.id))?.blockedReason).toMatch(/index\.lock/i);
    expect(await readFile(lock, "utf8")).toBe("");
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
