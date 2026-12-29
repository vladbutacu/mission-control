import { expect, it, vi } from "vitest";
import { assertIsolationPin, assertSafeGit, safeGitArgs, taskIsolation } from "../src/core/agents/isolation/boundary.ts";
import { approveIsolation, disableIsolation, isolationDigest } from "../src/core/agents/isolation/policy.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { mkdtemp, rm, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runIsolatedCheck } from "../src/core/agents/isolation/runtime.ts";

it("rejects removed or changed isolation for an enrolled task", () => {
  expect(() => assertIsolationPin("approved", undefined)).toThrow();
  expect(() => assertIsolationPin("approved", "changed")).toThrow();
  expect(() => assertIsolationPin("approved", "approved")).not.toThrow();
});

it("keeps a task pinned after its project policy is disabled", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-pin-"));
  const policy = { version: 1 as const, image: "example/agent@sha256:" + "a".repeat(64),
    network: "none" as const, credentialNames: [], memoryMb: 2048, cpus: 2, pids: 128 };
  try {
    await ensureHarnessRepository(root);
    const digest = isolationDigest(policy);
    await approveIsolation(root, "project", policy, digest, null);
    expect((await taskIsolation(root, "project", "task"))?.digest).toBe(digest);
    await disableIsolation(root, "project", digest);
    await expect(taskIsolation(root, "project", "task")).rejects.toThrow("isolation policy changed");
    const pins = path.join(root, "data/state/isolation-pins");
    await writeFile(path.join(pins, (await readdir(pins))[0]!), "{}");
    await expect(taskIsolation(root, "project", "task")).rejects.toThrow("Invalid isolation pin");
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("rejects executable repository Git filters", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-filter-"));
  const run = promisify(execFile);
  try {
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    vi.stubEnv("GIT_CONFIG_GLOBAL", "/dev/null");
    await run("git", ["init", "-q", root]);
    await assertSafeGit(root);
    await run("git", ["-C", root, "config", "filter.evil.clean", "touch /tmp/never-run"]);
    await expect(assertSafeGit(root)).rejects.toThrow("Git configuration");
  } finally { vi.unstubAllEnvs(); await rm(root, { recursive: true, force: true }); }
});

it("stops an isolated check before preparing Docker when cancelled", async () => {
  const signal = AbortSignal.abort();
  await expect(runIsolatedCheck({ version: 1, image: "example/agent@sha256:" + "a".repeat(64),
    network: "none", credentialNames: [], memoryMb: 2048, cpus: 2, pids: 128 },
  "/unused", ["node"], 1000, "", undefined, signal)).rejects.toThrow();
});

it("disables repository hooks and fsmonitor for host Git operations", () => {
  expect(safeGitArgs(["commit", "-m", "change"])).toEqual([
    "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-c", "submodule.recurse=false", "commit", "-m", "change"
  ]);
});

it("does not create isolation state while checking a native task without a project", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-native-"));
  try {
    await ensureHarnessRepository(root);
    const dir = path.join(root, "data/state");
    const before = await readdir(dir);
    expect(await taskIsolation(root, undefined, "native")).toBeUndefined();
    expect(await readdir(dir)).toEqual(before);
  } finally { await rm(root, { recursive: true, force: true }); }
});
