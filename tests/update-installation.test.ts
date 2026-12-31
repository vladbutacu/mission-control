import { mkdtemp, mkdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { verifiedInstallation } from "../scripts/update-installation.mjs";

describe("update installation ownership", () => {
  let dir: string;
  beforeEach(async () => { dir = await realpath(await mkdtemp(path.join(tmpdir(), "mc-global-"))); });
  afterEach(async () => { await rm(dir, { recursive: true, force: true }); });
  it("rejects a checkout even when it contains a built server", async () => {
    const pkg = path.join(dir, "checkout");
    await mkdir(path.join(pkg, "dist"), { recursive: true });
    await writeFile(path.join(pkg, "dist/server.js"), "server");
    expect(verifiedInstallation(pkg, "@example/mc")).toBe(false);
  });
  it.skipIf(process.platform === "win32")("requires a global package and its matching CLI link", async () => {
    const pkg = path.join(dir, "lib/node_modules/@example/mc");
    await mkdir(path.join(pkg, "bin"), { recursive: true });
    await mkdir(path.join(pkg, "dist"));
    await mkdir(path.join(dir, "bin"));
    await writeFile(path.join(pkg, "package.json"), JSON.stringify({ name: "@example/mc", bin: { "mission-control": "bin/mc.js" } }));
    await writeFile(path.join(pkg, "bin/mc.js"), "cli");
    await writeFile(path.join(pkg, "dist/server.js"), "server");
    expect(verifiedInstallation(pkg, "@example/mc")).toBe(false);
    await mkdir(path.join(dir, ".git"));
    await symlink(path.join(pkg, "bin/mc.js"), path.join(dir, "bin/mission-control"));
    expect(verifiedInstallation(pkg, "@example/mc")).toBe(true);
    await mkdir(path.join(pkg, ".git"));
    expect(verifiedInstallation(pkg, "@example/mc")).toBe(false);
  });
});
