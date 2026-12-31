import { transition } from "../scripts/update-record.mjs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { describe, expect, it, beforeEach, afterEach, vi } from "vitest";

import { makeGlobalInstallation } from "./update-fixture.ts";
import { createServer } from "../src/server/app.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import {
  cancelIdleUpdate,
  hasQueuedIdleUpdate,
  pollIdleUpdateNow,
  resetVersionCache
} from "../src/core/system/update.ts";

function registryLatest(version: string): void {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ version })
    }))
  );
}

describe("version + update routes", () => {
  let root: string;
  let packageRoot: string;
  let prefix: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-version-api-"));
    await ensureHarnessRepository(root);
    prefix = await mkdtemp(path.join(tmpdir(), "harness-version-api-pkg-"));
    packageRoot = await makeGlobalInstallation(prefix, "@vladbutacu/mission-control");
    await mkdir(path.join(packageRoot, "scripts"), { recursive: true });
    for (const name of ["apply-update.mjs", "update-record.mjs", "update-prepare.mjs", "update-handoff.mjs", "update-switch.mjs",
      "update-cutover.mjs", "update-ready.mjs", "update-watch.mjs", "update-installation.mjs"]) {
      await writeFile(path.join(packageRoot, "scripts", name), "// dummy helper\n");
    }
    resetVersionCache();
    cancelIdleUpdate();
    registryLatest("0.1.4");
  });

  afterEach(async () => {
    cancelIdleUpdate();
    vi.unstubAllGlobals();
    await Promise.all([
      rm(root, { recursive: true, force: true }),
      rm(prefix, { recursive: true, force: true })
    ]);
  });

  function app(overrides: { updateSpawn?: () => boolean; updateExit?: () => void } = {}) {
    return createServer({
      root,
      packageRoot,
      testMode: true,
      ...(overrides.updateSpawn ? { updateSpawn: overrides.updateSpawn } : {}),
      ...(overrides.updateExit ? { updateExit: overrides.updateExit } : {})
    });
  }

  it("GET /version reports installed, latest, behind, and canSelfUpdate", async () => {
    const res = await request(app()).get("/api/version");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      installed: "0.1.3",
      latest: "0.1.4",
      behind: true,
      canSelfUpdate: true
    });
  });

  it("GET /version reports not behind when installed matches latest", async () => {
    await writeFile(
      path.join(packageRoot, "package.json"),
      JSON.stringify({ name: "@vladbutacu/mission-control", version: "0.1.4" })
    );
    const res = await request(app()).get("/api/version");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ installed: "0.1.4", behind: false });
  });

  it("checks npm immediately and refreshes the normal version cache without installing", async () => {
    const updateSpawn = vi.fn(() => true);
    const api = request(app({ updateSpawn }));
    registryLatest("0.1.3");
    await api.get("/api/version").expect(200).expect((res) => expect(res.body.latest).toBe("0.1.3"));
    registryLatest("0.1.4");
    await api.get("/api/version").expect(200).expect((res) => expect(res.body.latest).toBe("0.1.3"));

    await api.post("/api/version/check").expect(200).expect((res) => {
      expect(res.body).toMatchObject({ installed: "0.1.3", latest: "0.1.4", behind: true });
    });
    await api.get("/api/version").expect(200).expect((res) => expect(res.body.latest).toBe("0.1.4"));
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(updateSpawn).not.toHaveBeenCalled();
    expect(hasQueuedIdleUpdate()).toBe(false);
  });

  it("reports a failed manual check while preserving the previous version status", async () => {
    const api = request(app());
    await api.get("/api/version").expect(200);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("offline"); }));
    await api.post("/api/version/check").expect(502).expect((res) => {
      expect(res.body.error).toContain("npm");
    });
    await api.get("/api/version").expect(200).expect((res) => expect(res.body.latest).toBe("0.1.4"));
  });

  it("rejects an unknown apply mode", async () => {
    const res = await request(app()).post("/api/update/apply").send({ mode: "bogus" });
    expect(res.status).toBe(400);
  });

  it("rejects a changed offer before claiming or starting the installer", async () => {
    const updateSpawn = vi.fn(() => true);
    const res = await request(app({ updateSpawn })).post("/api/update/apply").send({ mode: "now", target: "0.1.5" });
    expect(res.status).toBe(409);
    expect(updateSpawn).not.toHaveBeenCalled();
  });

  it("claims a single preparation without stopping or exiting the running service", async () => {
    const updateSpawn = vi.fn(() => true);
    const updateExit = vi.fn();
    const api = request(app({ updateSpawn, updateExit }));
    const first = await api.post("/api/update/apply").send({ mode: "now" });
    expect(first.status).toBe(200);
    const second = await api.post("/api/update/apply").send({ mode: "now" });
    expect(second.status).toBe(409);
    expect(updateSpawn).toHaveBeenCalledTimes(1);
    expect(updateExit).not.toHaveBeenCalled();
    expect(transition(root, first.body.attempt.id, { buildToken: "private" })).toBeTruthy();
    const status = await api.get("/api/version");
    for (const key of ["buildToken", "installation", "candidate", "ownerPid"]) {
      expect(status.body.attempt).not.toHaveProperty(key);
    }
    expect(status.body.attempt).toMatchObject({ from: "0.1.3", to: "0.1.4", mode: "now", stage: "preparing" });
  });

  it("mode=now returns 500 and does not exit when the updater cannot spawn", async () => {
    const updateExit = vi.fn();
    const res = await request(app({ updateSpawn: () => false, updateExit }))
      .post("/api/update/apply")
      .send({ mode: "now" });
    expect(res.status).toBe(500);
    expect(updateExit).not.toHaveBeenCalled();
  });

  it("mode=idle queues an update without exiting, then applies on idle", async () => {
    const updateSpawn = vi.fn(() => true);
    const updateExit = vi.fn();
    const res = await request(app({ updateSpawn, updateExit }))
      .post("/api/update/apply")
      .send({ mode: "idle" });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ queued: true });
    expect(updateExit).not.toHaveBeenCalled();
    expect(hasQueuedIdleUpdate()).toBe(true);

    await pollIdleUpdateNow();
    expect(hasQueuedIdleUpdate()).toBe(false);
    expect(updateSpawn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ MC_UPDATE_MODE: "idle" }));
    expect(updateSpawn).toHaveBeenCalledTimes(1);
    expect(updateExit).not.toHaveBeenCalled();
  });

  it("gates apply when the install has no built server entry", async () => {
    await rm(path.join(packageRoot, "dist", "server.js"));
    const res = await request(app()).post("/api/update/apply").send({ mode: "now" });
    expect(res.status).toBe(409);
  });
});
