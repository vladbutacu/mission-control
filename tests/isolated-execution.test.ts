import { expect, it } from "vitest";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { approveIsolation, disableIsolation, isolatedDockerArgs, isolationDigest, parseIsolationPolicy,
  isolationCapability, readIsolation } from "../src/core/agents/isolation/policy.ts";
import { prepareIsolation, runIsolatedCheck } from "../src/core/agents/isolation/runtime.ts";

const policy = { version: 1 as const, image: "example/agent@sha256:" + "a".repeat(64), network: "none" as const,
  credentialNames: ["OPENAI_API_KEY"], memoryMb: 2048, cpus: 2, pids: 128 };

it("requires a pinned image and refuses unsafe credentials and mounts", () => {
  expect(parseIsolationPolicy(policy)).toEqual(policy);
  expect(() => parseIsolationPolicy({ ...policy, image: "example/agent:latest" })).toThrow();
  expect(() => parseIsolationPolicy({ ...policy, credentialNames: ["PATH"] })).toThrow();
  expect(() => isolatedDockerArgs(policy, "run", "/tmp/a,b", "/tmp/git", ["agent"])).toThrow();
});

it("limits container access and rejects unsupported runner modes", () => {
  const args = isolatedDockerArgs(policy, "run", "/tmp/work", "/tmp/git", ["agent", "run"]);
  expect(args).toContain("--read-only");
  expect(args).toContain("--cap-drop=ALL");
  expect(args).toContain("--network=none");
  expect(args).toContain("--env=OPENAI_API_KEY");
  expect(args).not.toContain("--privileged");
  expect(isolationCapability("linux", "headless")).toBe(true);
  expect(isolationCapability("darwin", "headless")).toBe(true);
  expect(isolationCapability("win32", "headless")).toBe(false);
  expect(isolationCapability("linux", "interactive")).toBe(false);
  expect(isolationCapability("linux", "acp")).toBe(false);
});

it("binds approval and removal to the current policy", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-isolation-state-"));
  try {
    await ensureHarnessRepository(root);
    const digest = isolationDigest(policy);
    await expect(approveIsolation(root, "project", policy, "wrong", null)).rejects.toThrow("changed");
    await approveIsolation(root, "project", policy, digest, null);
    expect(await readIsolation(root, "project")).toEqual({ policy, digest });
    await expect(approveIsolation(root, "project", policy, digest, null)).rejects.toThrow("changed");
    await expect(disableIsolation(root, "project", "wrong")).rejects.toThrow("changed");
    await disableIsolation(root, "project", digest);
    expect(await readIsolation(root, "project")).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.skipIf(!process.env["MC_TEST_DOCKER_IMAGE"])("isolates a worktree and removes the container after timeout", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-isolation-live-"));
  const workspace = path.join(root, "workspace");
  const secret = path.join(root, "private-secret");
  const run = promisify(execFile);
  try {
    await ensureHarnessRepository(root);
    await mkdir(workspace);
    await writeFile(secret, "private");
    await writeFile(path.join(workspace, "tracked"), "initial");
    await run("git", ["init", "-q", workspace]);
    await run("git", ["-C", workspace, "add", "tracked"]);
    await run("git", ["-C", workspace, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-qm", "initial"]);
    const live = parseIsolationPolicy({ ...policy, image: process.env["MC_TEST_DOCKER_IMAGE"], credentialNames: [] });
    const script = "const fs=require('fs');if(fs.existsSync(" + JSON.stringify(secret) +
      ")||process.env.MC_HOST_SECRET)process.exit(1);fs.writeFileSync('result','isolated')";
    expect((await runIsolatedCheck(live, workspace, ["node", "-e", script], 30_000)).exitCode).toBe(0);
    expect(await readFile(path.join(workspace, "result"), "utf8")).toBe("isolated");
    const linked = path.join(root, "linked");
    await run("git", ["-C", workspace, "worktree", "add", "--detach", linked, "HEAD"]);
    const probe = await prepareIsolation(live, linked, ["node", "-e", `
      const fs = require("node:fs");
      if (fs.readFileSync(".git", "utf8").trim() !== "gitdir: /mc-git") process.exit(1);
      if (fs.readFileSync("tracked", "utf8") !== "initial") process.exit(2);
      try { fs.writeFileSync("tracked", "unexpected"); process.exit(3); }
      catch (error) { if (error.code !== "EROFS") throw error; }
    `], {}, undefined, true);
    try {
      await run(probe.command, probe.args, { env: probe.env, timeout: 30_000, killSignal: "SIGKILL" });
      await probe.verify();
    } finally { await probe.cleanup(); }
    const hang = "require('fs').writeFileSync('container',require('os').hostname());setInterval(()=>{},1000)";
    const start = Date.now();
    const stopped = await runIsolatedCheck(live, workspace, ["node", "-e", hang], 3000);
    expect(stopped.timedOut).toBe(true);
    expect(Date.now() - start).toBeLessThan(30_000);
    const id = await readFile(path.join(workspace, "container"), "utf8");
    expect(id).toMatch(/^[a-f0-9]{12}$/);
    expect((await run("docker", ["ps", "-aq", "--filter", "id=" + id])).stdout.trim()).toBe("");
  } finally { await rm(root, { recursive: true, force: true }); }
}, 180_000);

it("mounts the source read-only during planning and review", () => {
  const args = isolatedDockerArgs(policy, "run", "/tmp/work", "/tmp/git", ["agent"], undefined, true);
  expect(args).toContain("type=bind,src=/tmp/work,dst=/workspace,readonly");
});

it("checks the source Git configuration before a task worktree is created", async () => {
  const { prepareWorkspace } = await import("../src/core/worktrees/worktrees.ts");
  const { createTask } = await import("../src/core/tasks/tasks.ts");
  const root = await mkdtemp(path.join(tmpdir(), "mc-source-"));
  const repo = path.join(root, "repo");
  const run = promisify(execFile);
  try {
    await ensureHarnessRepository(root);
    await run("git", ["init", "-q", "-b", "main", repo]);
    await run("git", ["-C", repo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "--allow-empty", "-qm", "initial"]);
    const task = await createTask(root, { source: "manual", title: "Test", description: "Test", workflowId: "code-feature",
      targets: [{ raw: repo, path: repo, kind: "directory" }] });
    await approveIsolation(root, "project", policy, isolationDigest(policy), null);
    await run("git", ["-C", repo, "config", "filter.custom.clean", "cat"]);
    await expect(prepareWorkspace({ ...task, projectId: "project" }, { harnessRoot: root })).rejects.toThrow("Git configuration");
  } finally { await rm(root, { recursive: true, force: true }); }
});
