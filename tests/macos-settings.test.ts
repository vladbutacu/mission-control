import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { dashboardAccess, readInstallationToken } from "../src/server/dashboard-access.ts";
import { createServer } from "../src/server/app.ts";
import { locateSection, railLabel } from "../src/ui/features/settings/sections.ts";

const inspect = vi.fn();
const change = vi.fn();
const shortcut = vi.fn();
vi.mock("../src/server/macos-menu-settings.ts", () => ({
  inspectMacMenu: (...args: unknown[]) => inspect(...args),
  changeMacMenu: (...args: unknown[]) => change(...args),
  changeMenuShortcut: (...args: unknown[]) => shortcut(...args)
}));

describe("macOS settings", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "mc-menu-settings-"));
    await ensureHarnessRepository(root);
    inspect.mockReset();
    change.mockReset();
    shortcut.mockReset();
  });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });
  const app = () => createServer({ root, packageRoot: "/installed/package", testMode: true });

  it("places macOS under System", () => {
    expect(locateSection("macos")).toEqual({ tab: "system", section: "macos" });
    expect(railLabel("macos")).toBe("macOS");
  });
  it("reports registered and running independently and applies only allowed actions", async () => {
    const status = { available: true, enabled: true, running: false };
    inspect.mockResolvedValue(status);
    change.mockResolvedValue({ ...status, running: true });
    const server = app();
    expect((await request(server).get("/api/settings/macos")).body).toEqual(status);
    expect((await request(server).post("/api/settings/macos").send({ action: "start" })).body.running).toBe(true);
    expect(change).toHaveBeenCalledWith({ root, packageRoot: "/installed/package" }, "start");
    expect((await request(server).post("/api/settings/macos").send({ action: "exec" })).status).toBe(400);
    expect(change).toHaveBeenCalledTimes(1);
  });
  it("requires dashboard authentication before changing the companion", async () => {
    const access = dashboardAccess(root);
    await access.initialize(4827);
    const server = access.protect(app());
    const token = await readInstallationToken(root);
    const host = "127.0.0.1:4827";
    expect((await request(server).post("/api/settings/macos").set("Host", host).send({ action: "enable" })).status).toBe(401);
    expect((await request(server).post("/api/settings/macos").set("Host", host)
      .set("Authorization", "Bearer " + token).set("Origin", "https://evil.example").send({ action: "enable" })).status).toBe(403);
    expect(change).not.toHaveBeenCalled();
    change.mockResolvedValue({ available: true, enabled: true, running: true });
    expect((await request(server).post("/api/settings/macos").set("Host", host)
      .set("Authorization", "Bearer " + token).send({ action: "enable" })).status).toBe(200);
    expect(change).toHaveBeenCalledTimes(1);
  });
  it("validates shortcut actions and returns the confirmed bindings", async () => {
    const status = { available: true, enabled: true, running: true, shortcuts: { sam: 2, decisions: 0 } };
    shortcut.mockResolvedValue(status);
    const server = app();
    const response = await request(server).post("/api/settings/macos").send({ action: "shortcut", shortcut: "sam", value: 2, expected: 0 });
    expect(response.body).toEqual(status);
    expect(shortcut).toHaveBeenCalledWith({ root, packageRoot: "/installed/package" }, { action: "shortcut", shortcut: "sam", value: 2, expected: 0 });
    for (const body of [{ shortcut: "other", value: 1, expected: 0 }, { shortcut: "sam", value: 4, expected: 0 }, { shortcut: "sam", value: "2", expected: 0 }]) {
      expect((await request(server).post("/api/settings/macos").send({ action: "shortcut", ...body })).status).toBe(400);
    }
    expect(shortcut).toHaveBeenCalledTimes(1);
  });
  it("surfaces failed actions and rejects cross-site writes", async () => {
    change.mockRejectedValue(Error("launch failed"));
    const server = app();
    expect((await request(server).post("/api/settings/macos").set("Origin", "https://evil.example").send({ action: "enable" })).status).toBe(403);
    expect(change).not.toHaveBeenCalled();
    const response = await request(server).post("/api/settings/macos").send({ action: "enable" });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(response.body.error).toContain("launch failed");
  });
});
