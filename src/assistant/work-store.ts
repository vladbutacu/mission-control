import { randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, linkSync, openSync, mkdirSync, readdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createWork, restoreWork, serializeWork, type WorkState } from "./work.ts";

export function openWorkStore(directory: string, initial = createWork()) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const base = join(directory, "initial.json");

  function publish(path: string, state: WorkState) {
    const temp = join(directory, `.${randomUUID()}.tmp`);
    writeFileSync(temp, serializeWork(state), { flag: "wx", mode: 0o600, flush: true });
    try {
      // Only one writer can link the complete snapshot at this version.
      linkSync(temp, path);
      const parent = openSync(directory, "r");
      try {
        fsyncSync(parent);
      } finally {
        closeSync(parent);
      }
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw error;
    } finally {
      unlinkSync(temp);
    }
  }

  function load() {
    let latest = 0;
    for (const name of readdirSync(directory)) {
      const match = /^work-([1-9]\d*)\.json$/.exec(name);
      if (match) latest = Math.max(latest, Number(match[1]));
    }
    const path = latest ? join(directory, `work-${latest}.json`) : base;
    const state = restoreWork(readFileSync(path, "utf8"));
    if (latest && state.version !== latest) throw Error("invalid stored work version");
    return state;
  }

  function commit(expectedVersion: number, next: WorkState) {
    if (load().version !== expectedVersion || next.version !== expectedVersion + 1
      || !publish(join(directory, `work-${next.version}.json`), next)) throw Error("stale work version");
    return next;
  }

  if (!existsSync(base)) publish(base, initial);
  return { load, commit };
}
