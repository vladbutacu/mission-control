import { afterEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import {
  approveTrustedVerification, trustedPolicyDigest, runTrustedVerification, assertTrustedVerification, recordedVerification
} from "../src/core/review/trusted-verification.ts";

const exec = promisify(execFile);
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true }))); });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), "mc-trusted-"));
  roots.push(root);
  const cwd = path.join(root, "workspace");
  const state = path.join(root, "state");
  await mkdir(cwd);
  await mkdir(state);
  await ensureHarnessRepository(state);
  const git = (...args: string[]) => exec("git", args, { cwd });
  await git("init");
  await git("config", "user.email", "test@example.com");
  await git("config", "user.name", "Test");
  await writeFile(path.join(cwd, "value.txt"), "good");
  await git("add", ".");
  await git("commit", "-m", "initial");
  const revision = (await git("rev-parse", "HEAD")).stdout.trim();
  const policy = { version: 1 as const, checks: [{ id: "acceptance", timeoutMs: 2000,
    script: "import { readFileSync } from 'node:fs'; if (readFileSync('value.txt', 'utf8') !== 'good') process.exit(1);" }] };
  return { root: state, cwd, revision, policy, git };
}

describe("trusted verification", () => {
  it("uses the approved external test even when the workspace changes its hooks", async () => {
    const f = await fixture();
    await approveTrustedVerification(f.root, "project", f.policy, trustedPolicyDigest(f.policy), null);
    await mkdir(path.join(f.cwd, ".harness"));
    await writeFile(path.join(f.cwd, ".harness", "hooks.yml"), "hooks: []");
    await writeFile(path.join(f.cwd, "value.txt"), "bad");
    await f.git("add", ".");
    await f.git("commit", "-m", "change");
    const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
    const evidence = await runTrustedVerification(f.root, "project", f.cwd, revision);
    expect(evidence?.results[0]?.status).toBe("failed");
    await expect(assertTrustedVerification(f.root, "project", f.cwd, revision, evidence)).rejects.toThrow();
  });

  it("rejects stale evidence and unapproved policy changes", async () => {
    const f = await fixture();
    const digest = trustedPolicyDigest(f.policy);
    await approveTrustedVerification(f.root, "project", f.policy, digest, null);
    const evidence = await runTrustedVerification(f.root, "project", f.cwd, f.revision);
    await assertTrustedVerification(f.root, "project", f.cwd, f.revision, evidence);
    const changed = { ...f.policy, checks: [{ ...f.policy.checks[0]!, script: "process.exit(0)" }] };
    await expect(approveTrustedVerification(f.root, "project", changed, digest, digest)).rejects.toThrow();
    await approveTrustedVerification(f.root, "project", changed, trustedPolicyDigest(changed), digest);
    await expect(assertTrustedVerification(f.root, "project", f.cwd, f.revision, evidence)).rejects.toThrow();
    await writeFile(path.join(f.cwd, "value.txt"), "new");
    await f.git("add", ".");
    await f.git("commit", "-m", "new");
    const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
    await expect(assertTrustedVerification(f.root, "project", f.cwd, revision, evidence)).rejects.toThrow();
  });

  it("blocks timeouts and missing evidence", async () => {
    const f = await fixture();
    const policy = { version: 1 as const, checks: [{ id: "slow", timeoutMs: 100, script: "setTimeout(() => {}, 10000)" }] };
    await approveTrustedVerification(f.root, "project", policy, trustedPolicyDigest(policy), null);
    const evidence = await runTrustedVerification(f.root, "project", f.cwd, f.revision);
    expect(evidence?.results[0]?.status).toBe("timeout");
    await expect(assertTrustedVerification(f.root, "project", f.cwd, f.revision, evidence)).rejects.toThrow();
    await expect(assertTrustedVerification(f.root, "project", f.cwd, f.revision, undefined)).rejects.toThrow();
  });
  it("fails closed for isolated execution, dirty trees, and incomplete evidence", async () => {
    const f = await fixture();
    await approveTrustedVerification(f.root, "project", f.policy, trustedPolicyDigest(f.policy), null);
    await expect(runTrustedVerification(f.root, "project", f.cwd, f.revision, true)).rejects.toThrow("isolated executor");
    const evidence = await runTrustedVerification(f.root, "project", f.cwd, f.revision);
    expect(await recordedVerification(f.root, "project", f.revision, evidence)).toBe("passed");
    expect(await recordedVerification(f.root, "project", f.revision, undefined)).toBe("unavailable");
    expect(await recordedVerification(f.root, "project", f.revision, { ...evidence!, results: [] })).toBe("unavailable");
    await writeFile(path.join(f.cwd, "value.txt"), "changed");
    await expect(assertTrustedVerification(f.root, "project", f.cwd, f.revision, evidence)).rejects.toThrow("clean");
  });

});

it("tests the committed bytes even when local index flags hide edits", async () => {
  const f = await fixture();
  await writeFile(path.join(f.cwd, "value.txt"), "bad");
  await f.git("commit", "-am", "candidate");
  const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
  await f.git("update-index", "--assume-unchanged", "value.txt");
  await writeFile(path.join(f.cwd, "value.txt"), "good");
  await approveTrustedVerification(f.root, "project", f.policy, trustedPolicyDigest(f.policy), null);
  const evidence = await runTrustedVerification(f.root, "project", f.cwd, revision);
  expect(evidence?.results[0]?.status).toBe("failed");
});

it("prevents a candidate import from exiting before protected assertions", async () => {
  const f = await fixture();
  await writeFile(path.join(f.cwd, "candidate.mjs"), "process.exit(0)");
  await f.git("add", ".");
  await f.git("commit", "-m", "candidate");
  const revision = (await f.git("rev-parse", "HEAD")).stdout.trim();
  f.policy.checks[0]!.script = "import './candidate.mjs'; throw Error('failed assertion');";
  await approveTrustedVerification(f.root, "project", f.policy, trustedPolicyDigest(f.policy), null);
  expect((await runTrustedVerification(f.root, "project", f.cwd, revision))?.results[0]?.status).toBe("failed");
});

it("keeps both approved policies distinct for long project identifiers", async () => {
  const { approveIsolation, isolationDigest, readIsolation, disableIsolation } = await import("../src/core/agents/isolation/policy.ts");
  const f = await fixture();
  const id = "project-" + "a".repeat(256);
  const other = id + "b";
  const profile = { version: 1 as const, image: "example/agent@sha256:" + "a".repeat(64),
    network: "none" as const, credentialNames: [], memoryMb: 2048, cpus: 2, pids: 128 };
  const digest = isolationDigest(profile);
  await approveTrustedVerification(f.root, id, f.policy, trustedPolicyDigest(f.policy), null);
  await approveIsolation(f.root, id, profile, digest, null);
  expect(await readIsolation(f.root, other)).toBeUndefined();
  expect(await recordedVerification(f.root, other, f.revision, undefined)).toBe("skipped");
  expect((await readIsolation(f.root, id))?.digest).toBe(digest);
  await disableIsolation(f.root, id, digest);
  expect(await readIsolation(f.root, id)).toBeUndefined();
  expect(await recordedVerification(f.root, id, f.revision, undefined)).toBe("unavailable");
});
