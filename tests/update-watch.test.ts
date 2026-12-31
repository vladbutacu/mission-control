import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, it } from "vitest";
import { startSwitchWatcher } from "../scripts/update-watch.mjs";

let dir: string;
afterEach(async () => { if (dir) await rm(dir, { recursive: true, force: true }); });
describe("update switch watcher", () => {
  it("restores the package if the updater dies between directory moves", async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mc-watch-")));
    const installation = path.join(dir, "active");
    const candidate = path.join(dir, ".mc-update-stage", "candidate");
    const journal = path.join(dir, "journal.json");
    await mkdir(installation);
    await mkdir(candidate, { recursive: true });
    await writeFile(path.join(installation, "version"), "old");
    const owner = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    try {
      await startSwitchWatcher({ ownerPid: owner.pid!, installation, journal });
      await writeFile(journal, JSON.stringify({ installation, candidate, retired: installation + ".update-previous", phase: "moving" }));
      await rename(installation, installation + ".update-previous");
      owner.kill();
      for (let i = 0; i < 50; i++) {
        try { if (await readFile(path.join(installation, "version"), "utf8") === "old") return; } catch { /* wait */ }
        await new Promise(resolve => setTimeout(resolve, 100));
      }
      throw Error("Watcher did not recover the installation");
    } finally { owner.kill(); }
  });
});
