import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dependencyEnvironment, dependencyRuntime, resolveDependencyTools } from "../src/core/worktrees/dependency-runtime.ts";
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
  const steps = [{ inputs: [".nvmrc"], commands: [] }];
  expect((await resolveDependencyTools(cwd, steps, cwd, cwd)).bins).toEqual([cwd]);
  expect(process.env["PATH"]).toBe(before);
  await writeFile(path.join(cwd, ".nvmrc"), "900");
  await expect(resolveDependencyTools(cwd, steps, cwd, cwd)).rejects.toThrow(/900/);
});

async function executable(bin: string, name: string, body: string) {
  await mkdir(bin, { recursive: true });
  await writeFile(path.join(bin, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
}

it.skipIf(process.platform === "win32")("resolves mixed runtime pins and uses the same tools for setup and worktree commands", async () => {
  const home = path.join(cwd, "home");
  const system = path.join(home, "bin");
  const node = path.join(home, ".local/share/fnm/node-versions/v22.5.0/installation/bin");
  const python = path.join(home, ".pyenv/versions/3.12.2/bin");
  await executable(system, "node", "echo v26.0.0");
  await executable(system, "python3", "exit 1");
  await executable(node, "node", "echo v22.5.0");
  await executable(node, "npm", 'test "$(node --version)" = v22.5.0 || exit 1; echo 10.1.0');
  await executable(python, "python3", "echo Python 3.12.2");
  await plan({ "package.json": "{}", "package-lock.json": "{}", ".nvmrc": "22",
    "requirements.txt": "", ".python-version": "3.12" });
  const steps = await dependencyPlan(cwd);
  const before = process.env["PATH"];
  const { bins } = await resolveDependencyTools(cwd, steps, system, home);
  expect(bins).toEqual([node, python]);
  const base = { PATH: system };
  dependencyRuntime.run({ cwd, bins, env: {} }, () => {
    expect(dependencyEnvironment(cwd, base)["PATH"]).toBe([node, python, system].join(path.delimiter));
    expect(dependencyEnvironment(home, base)).toBe(base);
  });
  expect(process.env["PATH"]).toBe(before);
  await executable(system, "node", "echo v22.6.1");
  await executable(system, "npm", 'test "$(node --version)" = v22.6.1 || exit 1; echo 10.1.1');
  const preferred = await resolveDependencyTools(cwd, steps, system, home);
  expect(preferred.versions["node"]).toBe("v22.6.1");
  expect(preferred.bins).toEqual([python, system]);
});

it.skipIf(process.platform === "win32")("reports missing and broken commands together before installing anything", async () => {
  const bin = path.join(cwd, "bin");
  await executable(bin, "go", "exit 1");
  await plan({ "go.mod": "", "go.sum": "", "Cargo.toml": "", "Cargo.lock": "" });
  await expect(resolveDependencyTools(cwd, await dependencyPlan(cwd), bin, cwd)).rejects.toThrow(/go.*cargo/s);
});

it.skipIf(process.platform === "win32")("checks pinned uv interpreters, Java and wrapper permissions before any setup", async () => {
  const bin = path.join(cwd, "bin");
  await executable(bin, "uv", "echo uv 0.9.0");
  await executable(bin, "python3", "echo Python 3.11.0");
  await plan({ "uv.lock": "", "pyproject.toml": "", ".python-version": "3.12", "pom.xml": "", mvnw: "not executable" });
  await expect(resolveDependencyTools(cwd, await dependencyPlan(cwd), bin, cwd))
    .rejects.toThrow(/python3 3.12.*java.*mvnw/s);
});

it.skipIf(process.platform === "win32")("checks the declared package manager in the project without downloading it", async () => {
  const bin = path.join(cwd, "bin");
  await executable(bin, "pnpm", 'test -f package.json && test "$COREPACK_ENABLE_NETWORK" = 0 || exit 1; echo 9.0.0');
  await executable(bin, "node", "echo v22.1.0");
  await plan({ "package.json": '{"packageManager":"pnpm@9.0.0"}', "pnpm-lock.yaml": "" });
  const resolve = async () => resolveDependencyTools(cwd, await dependencyPlan(cwd), bin, path.join(cwd, "home"));
  expect((await resolve()).versions["pnpm"]).toBe("9.0.0");
  await writeFile(path.join(cwd, "package.json"), '{"packageManager":"pnpm@10.0.0"}');
  await expect(resolve()).rejects.toThrow(/pnpm 10.0.0/);
  await plan({ ".node-version": "22.1", ".nvmrc": "20" });
  await expect(resolve()).rejects.toThrow(/conflicting/i);
});

it.skipIf(process.platform === "win32")("refuses an existing virtual environment that shadows the pinned interpreter", async () => {
  const bin = path.join(cwd, "bin");
  await executable(bin, "python3", "echo Python 3.12.2");
  await executable(path.join(cwd, ".venv/bin"), "python3", "echo Python 3.11.9");
  await plan({ "requirements.txt": "", ".python-version": "3.12" });
  await expect(resolveDependencyTools(cwd, await dependencyPlan(cwd), bin, cwd)).rejects.toThrow(/.venv.*3.12/);
});
