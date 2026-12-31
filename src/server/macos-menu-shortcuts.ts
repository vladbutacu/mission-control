import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isMacShortcuts, isShortcutChange, type MacShortcutChange, type MacShortcuts } from "../shared/macos-menu-shortcuts.ts";

export async function requestMenuShortcuts(root: string, change: MacShortcutChange, timeout: number, pid: number): Promise<MacShortcuts> {
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("Invalid companion PID.");
  if (!isShortcutChange(change)) throw Error("Invalid shortcut.");
  const auth = path.join(root, "data", "auth");
  const dir = path.join(auth, "menu-control");
  await mkdir(dir, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  for (const entry of [auth, dir]) {
    const stat = await lstat(entry);
    if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) {
      throw Error("Menu control directory must be private.");
    }
  }
  const base = path.join(dir, randomUUID());
  const temporary = base + ".tmp";
  const request = base + ".request";
  const response = base + ".response";
  try {
    await writeFile(temporary, JSON.stringify({ ...change, expiresAt: Date.now() + timeout, pid }), { mode: 0o600, flag: "wx" });
    await rename(temporary, request);
    const deadline = Date.now() + timeout;
    while (Date.now() < deadline) {
      let result: { shortcuts?: unknown; error?: unknown } | null;
      try { result = JSON.parse(await readFile(response, "utf8")); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") break;
        await sleep(30);
        continue;
      }
      if (!result) break;
      if (typeof result["error"] === "string") throw Error(result["error"]);
      if (!isMacShortcuts(result["shortcuts"])) break;
      return result["shortcuts"];
    }
    // Remove an unclaimed request before checking the native state. A request
    // already opened by the companion may still be completing.
    await rm(request, { force: true }).catch(() => undefined);
    const reconcileUntil = Date.now() + 500;
    do {
      const state = await readMenuShortcuts(root, pid);
      if (state?.[change.shortcut] === change.value) return state;
      await sleep(30);
    } while (Date.now() < reconcileUntil);
    throw Error("Could not confirm the shortcut change. Check the current selection.");
  } finally {
    await Promise.allSettled([temporary, request, response].map(file => rm(file, { force: true })));
  }
}

export async function readMenuShortcuts(root: string, pid: number): Promise<MacShortcuts | undefined> {
  const dir = path.join(root, "data", "auth", "menu-control");
  try {
    for (const entry of [path.dirname(dir), dir]) {
      const stat = await lstat(entry);
      if (!stat.isDirectory() || (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o077)))) return undefined;
    }
    const state = JSON.parse(await readFile(path.join(dir, "state.json"), "utf8")) as { pid?: unknown; shortcuts?: unknown };
    return state["pid"] === pid && isMacShortcuts(state["shortcuts"]) ? state["shortcuts"] : undefined;
  } catch { return undefined; }
}

let startup: { pid: number; until: number } | undefined;

export function shortcutStartupPending(pid: number, now = Date.now()): boolean {
  if (!startup || startup.pid !== pid) startup = { pid, until: now + 5000 };
  return now < startup.until;
}
