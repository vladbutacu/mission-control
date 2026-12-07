import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { resolveNodePath } from "../src/core/worktrees/dependency-runtime.ts";
import { dependencyPlan } from "../src/core/worktrees/dependency-plan.ts";

let cwd: string;
beforeEach(async () => { cwd = await mkdtemp(path.join(tmpdir(), "mc-dependencies-")); });
afterEach(async () => { await rm(cwd, { recursive: true, force: true }); });

async function plan(files: Record<string, string>) {
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(cwd, name), content);
  return (await dependencyPlan(cwd)).flatMap((step) => step.commands.map((args) => args.join(" ")));
}

it.each([
  ["pnpm-lock.yaml", "pnpm install --frozen-lockfile"],
  ["yarn.lock", "yarn install --frozen-lockfile --non-interactive"],
  ["bun.lock", "bun install --frozen-lockfile"]
])("selects a locked Node install for %s", async (name, expected) => {
  expect(await plan({ "package.json": "{}", [name]: "" })).toEqual([expected]);
});

it("uses the declared Yarn generation and handles a mixed workspace", async () => {
  expect(await plan({
    "package.json": '{"packageManager":"yarn@4.6.0"}', "yarn.lock": "",
    "pyproject.toml": "", "uv.lock": "", "Cargo.toml": "", "Cargo.lock": "", "go.mod": "", "go.sum": ""
  })).toEqual(["yarn install --immutable", "uv sync --locked", "go mod download", "cargo fetch --locked"]);
});

it("keeps requirements installs in a worktree virtual environment", async () => {
  const commands = await plan({ "requirements.txt": "", "requirements-dev.txt": "" });
  expect(commands[0]).toMatch(/python3? -m venv .venv/);
  expect(commands[1]).toMatch(/venv.*python.* -m pip install -r requirements.txt -r requirements-dev.txt/);
});

it("does not guess a package manager for an ambiguous or absent manifest", async () => {
  expect(await plan({ "README.md": "" })).toEqual([]);
  await expect(plan({ "package.json": "{}", "pnpm-lock.yaml": "", "yarn.lock": "" })).rejects.toThrow(/multiple/i);
});

it("rejects linked dependency inputs", async () => {
  await mkdir(path.join(cwd, "elsewhere"));
  await symlink("elsewhere", path.join(cwd, "package-lock.json"));
  await expect(plan({ "package.json": "{}" })).rejects.toThrow(/link/i);
});

it("uses an installed pinned Node version without changing the daemon PATH", async () => {
  const before = process.env["PATH"];
  const tool = process.platform === "win32" ? "node.exe" : "node";
  await symlink(process.execPath, path.join(cwd, tool));
  await writeFile(path.join(cwd, ".nvmrc"), process.versions.node.split(".")[0]!);
  expect(await resolveNodePath(cwd, cwd)).toBe(cwd);
  expect(process.env["PATH"]).toBe(before);
  await writeFile(path.join(cwd, ".nvmrc"), "900");
  await expect(resolveNodePath(cwd, cwd)).rejects.toThrow(/900/);
});
