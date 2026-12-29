import { execFileSync } from "node:child_process";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { approveIsolation, disableIsolation, isolationDigest, readIsolation, type IsolationPolicy } from "../src/core/agents/isolation/policy.ts";
import { createSkillTrialRunner } from "../src/core/baseline/skill-trial-runner.ts";

const turn = vi.hoisted(() => vi.fn());
vi.mock("../src/runners/index.ts", () => ({ createAgentRunner: () => ({ runTurn: turn, abort: vi.fn() }) }));
vi.mock("../src/core/agents/config/operation-launch.ts", () => ({
  resolveOperationLaunch: async () => ({ tool: { id: "codex" }, pool: { modelArgs: ["--model", "fixture"] }, effort: "high" })
}));

it("prepares separate disposable checkouts using the same isolation, effort and source tree", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-eval-adapter-"));
  await ensureHarnessRepository(root);
  const policy: IsolationPolicy = { version: 1, image: "fixture@sha256:" + "a".repeat(64), network: "none",
    credentialNames: [], memoryMb: 512, cpus: 1, pids: 64 };
  const isolation = isolationDigest(policy);
  const dirs: string[] = [];
  const trees: string[] = [];
  try {
    await approveIsolation(root, "project", policy, isolation, null);
    const runner = await createSkillTrialRunner(root, "project");
    turn.mockImplementation(async request => {
      expect(request.task.effort).toBe("high");
      expect(request.task.projectId).toBe("project");
      expect(request.mode).toBe("plan");
      expect((await readIsolation(request.harnessRoot, "project"))?.digest).toBe(isolation);
      dirs.push(request.cwd);
      trees.push(execFileSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: request.cwd, encoding: "utf8" }));
      return { reply: "ok", exitCode: 0 };
    });
    for (const skill of ["base", "candidate"]) {
      await runner.execute({ skill: "planning", baseline: "base", proposalDigest: "one", projectId: "project",
        model: runner.model, effort: "high", isolation, derived: ["source"],
        budget: { attempts: 4, elapsedMs: 20000, unknownCost: "block" } }, skill,
      { id: "case1", prompt: "Plan the migration." }, new AbortController().signal);
    }
    expect(new Set(dirs).size).toBe(2);
    expect(new Set(trees).size).toBe(1);
    for (const dir of dirs) await expect(stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects a prepared evaluation when the resolved model or effort has changed", async () => {
  turn.mockReset();
  const root = await mkdtemp(join(tmpdir(), "mc-eval-config-"));
  await ensureHarnessRepository(root);
  const policy: IsolationPolicy = { version: 1, image: "fixture@sha256:" + "a".repeat(64), network: "none",
    credentialNames: [], memoryMb: 512, cpus: 1, pids: 64 };
  const isolation = isolationDigest(policy);
  try {
    await approveIsolation(root, "project", policy, isolation, null);
    const runner = await createSkillTrialRunner(root, "project");
    await expect(runner.execute({ skill: "planning", baseline: "base", proposalDigest: "one", projectId: "project",
      model: "different-model", effort: "high", isolation, derived: ["source"],
      budget: { attempts: 4, elapsedMs: 20000, unknownCost: "block" } }, "base",
    { id: "case1", prompt: "Plan the migration." }, new AbortController().signal)).rejects.toThrow("configuration changed");
    expect(turn).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(["revoked", "aborted"])("does not launch a trial when %s before dispatch", async reason => {
  turn.mockReset().mockResolvedValue({ reply: "ok", exitCode: 0 });
  const root = await mkdtemp(join(tmpdir(), "mc-eval-interrupt-"));
  try {
    await ensureHarnessRepository(root);
    const policy: IsolationPolicy = { version: 1, image: "fixture@sha256:" + "a".repeat(64), network: "none",
      credentialNames: [], memoryMb: 512, cpus: 1, pids: 64 };
    const isolation = isolationDigest(policy);
    await approveIsolation(root, "project", policy, isolation, null);
    const runner = await createSkillTrialRunner(root, "project");
    if (reason === "revoked") await disableIsolation(root, "project", isolation);
    const controller = new AbortController();
    const trial = runner.execute({ skill: "planning", baseline: "base", proposalDigest: "one", projectId: "project",
      model: runner.model, effort: "high", isolation, derived: ["source"],
      budget: { attempts: 4, elapsedMs: 20000, unknownCost: "block" } }, "candidate",
    { id: "case1", prompt: "Plan the migration." }, controller.signal);
    if (reason === "aborted") controller.abort();
    await expect(trial).rejects.toThrow(reason === "revoked" ? /isolation changed/i : /abort/i);
    expect(turn).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
});
