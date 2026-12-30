import { describe, expect, it, vi } from "vitest";
import { buildConversationPrompt, buildConversationFollowupPrompt } from "../src/core/workflows/prompts.ts";
import type { HarnessTask } from "../src/core/types.ts";
import type { WorkflowStep } from "../src/core/workflows/types.ts";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { onboardProject } from "../src/core/projects/registry.ts";
import { createTask, getTask } from "../src/core/tasks/tasks.ts";
import { processNextApprovedTask } from "../src/daemon/processor.ts";
import { requestVersionedPlanChanges } from "../src/core/tasks/plan-decisions.ts";
import { DeterministicAgentRunner } from "./helpers/deterministic-runner.ts";
import { createWorkflowDaemonRoot, execFileAsync } from "./helpers/workflow-daemon-helpers.ts";

const task: HarnessTask = {
  id: "task", title: "Fix payload", description: "Handle missing payload", agent: "codex",
  source: "manual", links: [], targets: [], messages: [],
  createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z"
};
const step: WorkflowStep = { id: "plan", kind: "conversation", agent: "codex", approval: "none" };

describe("repository planning prompts", () => {
  for (const [name, build] of [
    ["initial", buildConversationPrompt],
    ["revised", buildConversationFollowupPrompt]
  ] as const) {
    it(`requires read-only inspection for the ${name} plan`, () => {
      const prompt = build(task, step, "/repo", "/root", "Kernel", "", true);
      expect(prompt).toContain("Inspect existing code and tests");
      expect(prompt).toContain("Cite file paths, test names");
      expect(prompt).toContain("only remaining changes");
      expect(prompt).toContain("If repository access is unavailable");
      expect(prompt).toContain("read-only commands");
      expect(prompt).not.toContain("Do NOT execute any commands");
    });

    it(`keeps the ${name} non-repository plan usable without commands`, () => {
      const prompt = build(task, step, "/scratch", "/root", "Kernel");
      expect(prompt).toContain("Do NOT execute any commands");
      expect(prompt).not.toContain("Inspect existing code and tests");
    });
  }
});

it("grounds both initial and revised daemon plans in the bound repository", async () => {
  const root = await createWorkflowDaemonRoot();
  const repo = await mkdtemp(path.join(tmpdir(), "planning-grounding-"));
  try {
    await execFileAsync("git", ["init"], { cwd: repo });
    const project = await onboardProject(root, { repoPath: repo });
    const task = await createTask(root, {
      title: "Handle missing payload", description: "Handle absent payloads.",
      source: "manual", workflowId: "bugfix", projectId: project.id, repoPath: repo,
      targets: [{ raw: `@${repo}`, path: repo, kind: "directory" }],
      reviewPreference: "plan_and_final"
    });
    const runner = new DeterministicAgentRunner("codex");
    const run = vi.spyOn(runner, "runTurn");
    runner.setReplies([JSON.stringify({
      outcome: "plan", content: "Fix payload handling.", references: ["src/payload.ts"],
      scope: "unchanged", openDecision: null
    })]);
    await processNextApprovedTask(root, { runner, wait: true });
    const settled = (await getTask(root, task.id))!;
    expect(settled.workflowRun?.planDecision?.status, settled.blockedReason).toBe("pending");
    await requestVersionedPlanChanges(root, task.id, 1, "Cover the old payload format.");
    await processNextApprovedTask(root, { runner, wait: true });
    expect(run.mock.calls).toHaveLength(2);
    for (const [turn] of run.mock.calls) {
      expect(turn.cwd).toBe(await realpath(repo));
      expect(turn.prompt).toContain("Inspect existing code and tests");
      expect(turn.prompt).toContain("only remaining changes");
      expect(turn.prompt).toContain("If repository access is unavailable");
      expect(turn.prompt).toContain("read-only commands");
    }
    const unbound = await createTask(root, {
      title: "Handle missing payload", description: "Handle absent payloads.",
      source: "manual", workflowId: "bugfix", projectId: project.id, repoPath: repo,
      targets: []
    });
    await processNextApprovedTask(root, { runner, wait: true });
    expect(run.mock.calls.at(-1)?.[0].task.id).toBe(unbound.id);
    expect(run.mock.calls.at(-1)?.[0].prompt).toContain("No repository workspace was prepared");
  } finally {
    await Promise.all([rm(root, { recursive: true, force: true }), rm(repo, { recursive: true, force: true })]);
  }
});

it("gives a rejected Code Feature plan a consistent read-only revision contract", async () => {
  const root = await createWorkflowDaemonRoot();
  const repo = await mkdtemp(path.join(tmpdir(), "planning-revision-"));
  try {
    await execFileAsync("git", ["init"], { cwd: repo });
    const project = await onboardProject(root, { repoPath: repo });
    const ticket = await createTask(root, {
      title: "Handle missing payload", description: "Handle absent payloads.", source: "manual",
      workflowId: "code-feature", projectId: project.id, repoPath: repo,
      targets: [{ raw: "@" + repo, path: repo, kind: "directory" }]
    });
    const runner = new DeterministicAgentRunner("codex");
    const reviewerRunner = new DeterministicAgentRunner("claude");
    const turns = vi.spyOn(runner, "runTurn");
    runner.setReplies(["Add a decoder.", "Reuse the decoder and check for missing input."].map(content =>
      JSON.stringify({ outcome: "plan", content, references: ["decoder.ts"], scope: "unchanged", openDecision: null })));
    vi.spyOn(reviewerRunner, "runTurn").mockResolvedValue({
      reply: JSON.stringify({ decision: "request_changes", summary: "Verify the existing decoder.", comments: [] }),
      sessionId: "separate-review", exitCode: 0, command: "review", rawLog: ""
    });
    for (let i = 0; i < 3; i++) await processNextApprovedTask(root, { runner, reviewerRunner, wait: true });
    expect(turns.mock.calls).toHaveLength(2);
    const revision = turns.mock.calls[1]![0];
    expect(revision.prompt).toContain("Verify the existing decoder.");
    for (const [turn] of turns.mock.calls) {
      expect(turn.mode).toBe("plan");
      expect(turn.prompt).toContain("Allowed actions: `read`, `plan`, `converse`");
      expect(turn.prompt).toContain("Return a JSON object");
      expect(turn.prompt).not.toMatch(/Only plan and converse|FINAL_PLAN:|final plan marker|inside a fenced block/);
      expect(turn.prompt).toContain("unavailable project note");
    }
    expect((await getTask(root, ticket.id))?.workflowRun).toMatchObject({
      currentStepId: "plan_review", planArtifacts: [{ version: 1 }, { version: 2, content: "Reuse the decoder and check for missing input." }]
    });
  } finally {
    await Promise.all([rm(root, { recursive: true, force: true }), rm(repo, { recursive: true, force: true })]);
  }
});
