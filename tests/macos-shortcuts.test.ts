import { execFileSync } from "node:child_process";
import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";

it("handles upgrade status in the display path and persists registered shortcuts", async () => {
  const source = await readFile("bin/menu.swift", "utf8");
  const register = source.slice(source.indexOf("private func register("), source.indexOf("@objc private func changeShortcut"));
  const display = source.slice(source.indexOf("private func display("), source.indexOf("private func refresh("));
  expect(register).toContain("defaults.set(index, forKey: action.preference)");
  expect(register).not.toContain('value == "upgrade"');
  expect(display).toContain('value == "upgrade"');
  expect(display).toContain("Needs you · Restart Mission Control");
});

it.skipIf(process.platform !== "darwin")("compiles the production menu companion", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-menu-compile-"));
  try {
    execFileSync("/usr/bin/swiftc", ["-module-cache-path", path.join(root, "cache"), "bin/menu-shortcuts.swift", "bin/menu.swift", "-o", path.join(root, "menu")], { timeout: 120_000 });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 150_000);

it.skipIf(process.platform !== "darwin")("preserves independent shortcut bindings on conflicts and releases them", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-shortcuts-"));
  try {
    const main = path.join(root, "main.swift");
    const binary = path.join(root, "shortcuts");
    await copyFile("tests/macos-shortcuts.swift", main);
    execFileSync("/usr/bin/swiftc", ["-module-cache-path", path.join(root, "cache"), "bin/menu-shortcuts.swift", main, "-o", binary], { timeout: 120_000 });
    expect(execFileSync(binary, { encoding: "utf8" })).toBe("");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 150_000);

it.skipIf(process.platform !== "darwin" || process.env["GITHUB_ACTIONS"] !== "true" || !process.env["RUNNER_TEMP"])("preserves bindings when another process owns a native shortcut", async () => {
  const root = await mkdtemp(path.join(process.env["RUNNER_TEMP"]!, "mc-native-shortcuts-"));
  try {
    const main = path.join(root, "main.swift");
    const binary = path.join(root, "shortcuts");
    await copyFile("tests/macos-native-shortcuts.swift", main);
    execFileSync("/usr/bin/swiftc", ["-module-cache-path", path.join(root, "cache"), "bin/menu-shortcuts.swift", main, "-o", binary], { timeout: 120_000 });
    expect(execFileSync(binary, { encoding: "utf8", timeout: 30_000 })).toContain("Native shortcut conflict and release verified");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 150_000);
