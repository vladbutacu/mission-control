import { access, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { execFile as execFileCallback } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { pathToFileURL } from "node:url";

import { describe, expect, it } from "vitest";

const execFile = promisify(execFileCallback);

describe("backup lock recovery guard", () => {
  it("serializes stale lock reclaimers across processes", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "mc-lock-reclaim-"));
    const moduleUrl = pathToFileURL(path.resolve("src/core/backup/lock-reclaim.ts")).href;
    const startPath = path.join(root, "start");
    const eventsPath = path.join(root, "events");
    const childScript = `
      import { access, appendFile, writeFile } from "node:fs/promises";
      const { withBackupLockReclaim } = await import(${JSON.stringify(moduleUrl)});
      const readyPath = process.argv[1];
      const gatePath = process.argv[2];
      const eventsPath = process.argv[3];
      await writeFile(readyPath, "ready");
      for (;;) {
        try { await access(gatePath); break; }
        catch { await new Promise((resolve) => setTimeout(resolve, 5)); }
      }
      await withBackupLockReclaim("same-test-lock", async () => {
        await appendFile(eventsPath, "start:" + process.pid + "\\n");
        await new Promise((resolve) => setTimeout(resolve, 60));
        await appendFile(eventsPath, "end:" + process.pid + "\\n");
      });
    `;
    const startChild = (name: string) => execFile(process.execPath, [
      "--experimental-strip-types",
      "--disable-warning=ExperimentalWarning",
      "--input-type=module",
      "-e",
      childScript,
      path.join(root, `${name}.ready`),
      startPath,
      eventsPath
    ]);

    try {
      const children = [startChild("first"), startChild("second")];
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        try {
          await Promise.all([access(path.join(root, "first.ready")), access(path.join(root, "second.ready"))]);
          break;
        } catch {
          await new Promise((resolve) => setTimeout(resolve, 10));
        }
      }
      await writeFile(startPath, "go");
      await Promise.all(children);

      const events = (await readFile(eventsPath, "utf8")).trim().split("\n");
      expect(events).toHaveLength(4);
      expect(events[0]?.replace("start:", "")).toBe(events[1]?.replace("end:", ""));
      expect(events[2]?.replace("start:", "")).toBe(events[3]?.replace("end:", ""));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
