import { copyFile, mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { switchInstallation, recoverSwitch, markStartup, finishSwitch, completeStartup } from "../scripts/update-switch.mjs";

import { publishReady, readyPath } from "../scripts/update-ready.mjs";
import { recordPath } from "../scripts/update-record.mjs";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";

describe("update switch journal", () => {
  let dir: string;
  let installation: string;
  let candidate: string;
  let journalPath: string;
  beforeEach(async () => {
    dir = await realpath(await mkdtemp(path.join(tmpdir(), "mc-switch-")));
    installation = path.join(dir, "active");
    candidate = path.join(dir, ".mc-update-stage", "candidate");
    journalPath = path.join(dir, "journal.json");
    await mkdir(installation);
    await mkdir(candidate, { recursive: true });
    await writeFile(path.join(installation, "version"), "old");
    await writeFile(path.join(candidate, "version"), "new");
  });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  it("restores the previous package before startup and repairs forward after startup", async () => {
    switchInstallation({ installation, candidate, journalPath });
    recoverSwitch(journalPath, installation);
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("old");
    await mkdir(candidate, { recursive: true });
    await writeFile(path.join(candidate, "version"), "new");
    switchInstallation({ installation, candidate, journalPath });
    markStartup(journalPath, installation);
    recoverSwitch(journalPath, installation);
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("new");
    finishSwitch(journalPath, installation);
  });
  it("enforces the target version before importing the server on direct startup", async () => {
    switchInstallation({ installation, candidate, journalPath: path.join(dir, ".mission-control", "update-switch.json"), target: "2.0.0" });
    markStartup(path.join(dir, ".mission-control", "update-switch.json"), installation);
    const scripts = path.join(installation, "scripts");
    await mkdir(scripts);
    for (const name of ["server-entry.mjs", "update-switch.mjs"]) {
      await copyFile(fileURLToPath(new URL("../scripts/" + name, import.meta.url)), path.join(scripts, name));
    }
    await writeFile(path.join(installation, "package.json"), JSON.stringify({ type: "module", version: "1.9.9" }));
    const imported = path.join(dir, "server-imported");
    await writeFile(path.join(scripts, "server-main.js"), `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(imported)}, "yes");`);
    const run = () => promisify(execFile)(process.execPath, [path.join(scripts, "server-entry.mjs")], {
      env: { ...process.env, HARNESS_ROOT: dir }
    });
    await expect(run()).rejects.toThrow();
    await expect(readFile(imported)).rejects.toThrow();
    await writeFile(path.join(installation, "package.json"), JSON.stringify({ type: "module", version: "2.0.0-rc.1" }));
    await expect(run()).rejects.toThrow();
    await writeFile(path.join(installation, "package.json"), JSON.stringify({ type: "module", version: "2.1.0" }));
    await run();
    expect(await readFile(imported, "utf8")).toBe("yes");
  });
  it("preserves an unrelated failed directory on a normal update", async () => {
    const unrelated = installation + ".update-failed";
    await mkdir(unrelated);
    await writeFile(path.join(unrelated, "document"), "keep");
    switchInstallation({ installation, candidate, journalPath, target: "2.0.0" });
    markStartup(journalPath, installation);
    finishSwitch(journalPath, installation);
    expect(await readFile(path.join(unrelated, "document"), "utf8")).toBe("keep");
  });
  it("finalizes a recovered startup only after the target version is ready", async () => {
    switchInstallation({ installation, candidate, journalPath, target: "2.0.0" });
    markStartup(journalPath, installation);
    completeStartup(journalPath, installation, "1.0.0");
    expect(await readFile(installation + ".update-previous/version", "utf8")).toBe("old");
    completeStartup(journalPath, installation, "2.0.0");
    await expect(readFile(journalPath)).rejects.toThrow();
    await expect(readFile(installation + ".update-previous/version")).rejects.toThrow();
  });
  it("finalizes a healthy startup above the journal target", async () => {
    switchInstallation({ installation, candidate, journalPath, target: "2.0.0" });
    markStartup(journalPath, installation);
    completeStartup(journalPath, installation, "2.1.0");
    await expect(readFile(journalPath)).rejects.toThrow();
  });
  it("keeps a healthy startup available when retired cleanup fails", async () => {
    switchInstallation({ installation, candidate, journalPath, target: "2.0.0" });
    markStartup(journalPath, installation);
    const remove = () => { throw Object.assign(Error("denied"), { code: "EACCES" }); };
    expect(() => completeStartup(journalPath, installation, "2.0.0", remove)).not.toThrow();
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("new");
    expect(JSON.parse(await readFile(journalPath, "utf8"))).toMatchObject({ cleanup: "failed" });
  });
  it("keeps serving if the readiness record cannot be published", async () => {
    await ensureHarnessRepository(dir);
    await mkdir(readyPath(dir), { recursive: true });
    await writeFile(recordPath(dir), JSON.stringify({ stage: "starting", result: null, to: "2.0.0" }));
    expect(() => publishReady(dir, "2.0.0", process.pid, 4827)).not.toThrow();
  });
  it("rejects a journal pointing outside the installation directory", async () => {
    await writeFile(journalPath, JSON.stringify({ installation, candidate, retired: "/tmp/unrelated", phase: "moving" }));
    expect(() => recoverSwitch(journalPath, installation)).toThrow();
    expect(await readFile(path.join(installation, "version"), "utf8")).toBe("old");
  });
});
