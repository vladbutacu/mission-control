import { mkdtemp, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { requestMenuShortcuts } from "../src/server/macos-menu-shortcuts.ts";

let root: string;
beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "mc-shortcut-channel-")); await ensureHarnessRepository(root); await mkdir(path.join(root, "data/auth"), { recursive: true, mode: 0o700 }); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it.each([true, false])("reconciles an unreadable response but honors explicit rejection (rejected %s)", async rejected => {
  const operation = requestMenuShortcuts(root, { shortcut: "sam", value: 2, expected: 0 }, 2000, 123);
  const dir = path.join(root, "data/auth/menu-control");
  let file: string | undefined;
  for (let i = 0; i < 100 && !file; i++) {
    file = (await readdir(dir).catch(() => [])).find(name => name.endsWith(".request"));
    if (!file) await sleep(10);
  }
  expect(file).toBeDefined();
  const request = JSON.parse(await readFile(path.join(dir, file!), "utf8"));
  expect(request).toMatchObject({ shortcut: "sam", value: 2, expected: 0 });
  expect(request.expiresAt).toBeGreaterThan(Date.now());
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ pid: 123, shortcuts: { sam: 2, decisions: 0 } }));
  await writeFile(path.join(dir, "response.tmp"), rejected ? JSON.stringify({ shortcuts: { sam: 1, decisions: 2 }, error: "Shortcut unavailable." }) : "{");
  await rename(path.join(dir, "response.tmp"), path.join(dir, file!.replace(".request", ".response")));
  if (!rejected) return expect(operation).resolves.toEqual({ sam: 2, decisions: 0 });
  await expect(operation).rejects.toThrow("Shortcut unavailable");
});

it("accepts only valid native responses and cleans up timed out requests", async () => {
  await expect(requestMenuShortcuts(root, { shortcut: "sam", value: 0, expected: 1 }, 60, 123)).rejects.toThrow("confirm");
  const files = await readdir(path.join(root, "data/auth/menu-control"));
  expect(files).toEqual([]);
});

it("reads only state published by the current companion", async () => {
  const { readMenuShortcuts } = await import("../src/server/macos-menu-shortcuts.ts");
  const dir = path.join(root, "data/auth/menu-control");
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ pid: 123, shortcuts: { sam: 1, decisions: 2 } }));
  expect(await readMenuShortcuts(root, 123)).toEqual({ sam: 1, decisions: 2 });
  expect(await readMenuShortcuts(root, 124)).toBeUndefined();
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ pid: 123, shortcuts: { sam: 4, decisions: 2 } }));
  expect(await readMenuShortcuts(root, 123)).toBeUndefined();
});

it.skipIf(process.platform !== "darwin")("runs the native channel with fake bindings across restarts", async () => {
  const { execFileSync } = await import("node:child_process");
  const { copyFile } = await import("node:fs/promises");
  const main = path.join(root, "main.swift");
  const binary = path.join(root, "channel");
  await copyFile("tests/macos-menu-channel.swift", main);
  execFileSync("/usr/bin/swiftc", ["bin/menu-shortcuts.swift", main, "-o", binary], { timeout: 120_000 });
  execFileSync(binary, [root], { timeout: 10_000 });
}, 150_000);

it("reconciles a lost acknowledgement against state from the same process", async () => {
  const dir = path.join(root, "data/auth/menu-control");
  await mkdir(dir, { mode: 0o700 });
  await writeFile(path.join(dir, "state.json"), JSON.stringify({ pid: 123, shortcuts: { sam: 2, decisions: 0 } }));
  expect(await requestMenuShortcuts(root, { shortcut: "sam", value: 2, expected: 0 }, 60, 123)).toEqual({ sam: 2, decisions: 0 });
  await expect(requestMenuShortcuts(root, { shortcut: "sam", value: 2, expected: 0 }, 60, 124)).rejects.toThrow("confirm");
});

it("limits initialization grace to the first observation of each process", async () => {
  const { shortcutStartupPending } = await import("../src/server/macos-menu-shortcuts.ts");
  expect(shortcutStartupPending(301, 1000)).toBe(true);
  expect(shortcutStartupPending(301, 5999)).toBe(true);
  expect(shortcutStartupPending(301, 6000)).toBe(false);
  expect(shortcutStartupPending(302, 6000)).toBe(true);
});
