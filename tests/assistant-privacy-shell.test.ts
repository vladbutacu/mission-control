import { viewerOrigin } from "../src/assistant/service/viewer-origin.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

it("publishes only the canonical independent viewer origin, without simulation or private state", async () => {
  const root = await mkdtemp(join(tmpdir(), "viewer-shell-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  onTestFinished(() => { vi.unstubAllEnvs(); });
  await ensureHarnessRepository(root);
  vi.stubEnv("HARNESS_SAM_SIMULATION", undefined);
  const target = "http://[::1]:41234";
  for (const candidate of [target, undefined, "http://127.0.0.1:41234", target + "/", target + "?secret",
    "http://[::1]:80", "http://[::1]:0", "http://[::1]:65536", "http://[::1]:041234", "http://localhost:41234"]) {
    expect(viewerOrigin(candidate)).toBe(candidate === target ? target : null);
  }
  for (const candidate of [target, undefined, "http://127.0.0.1:41234"]) {
    vi.stubEnv("HARNESS_SAM_VIEWER_ORIGIN", candidate);
    const api = request(createServer({ root, testMode: true }));
    const response = await api.get("/api/state").expect(200);
    expect(response.headers["x-sam-viewer-origin"]).toBe(candidate === target ? target : undefined);
    expect(response.headers["x-sam-simulation"]).toBeUndefined();
    expect(response.body).not.toHaveProperty("assistant");
    await api.get("/api/assistant").expect(404);
  }
});
