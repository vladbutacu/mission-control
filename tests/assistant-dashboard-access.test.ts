import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { expect, it, onTestFinished, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

const viewer = "http://[::1]:41234";
const access = "/api/assistant/access";
const redeem = access + "/redeem";
const digest = "ab".repeat(32);

async function dashboard(enabled = "1", origin = viewer) {
  const root = await mkdtemp(join(tmpdir(), "dashboard-access-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  await ensureHarnessRepository(root);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("HARNESS_SAM_SAMPLE_ACCESS", enabled || undefined);
  vi.stubEnv("HARNESS_SAM_VIEWER_ORIGIN", origin);
  const server = createServer({ root, testMode: true }).listen(0, "127.0.0.1");
  await once(server, "listening");
  onTestFinished(() => { server.close(); });
  const api = request(server);
  const address = server.address();
  if (!address || typeof address === "string") throw Error("Expected TCP server");
  const dashboardOrigin = "http://127.0.0.1:" + address.port;
  const post = (path = access) => {
    const req = api.post(path).type("text/plain");
    if (path === redeem) return req.set("Origin", viewer);
    return req.set("Origin", dashboardOrigin).set("X-Sam-Viewer-Origin", viewer).set("Cookie", "session=synthetic");
  };
  const consume = () => post(redeem).set("X-Sam-Viewer", "1").send(digest);
  return { api, post, consume };
}

it("admits a paired challenge once and keeps it out of dashboard state", async () => {
  const { api, post, consume } = await dashboard();
  const response = await post().send(digest).expect(204).expect("Cache-Control", "no-store");
  expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  expect(response.headers["access-control-allow-credentials"]).toBeUndefined();
  const state = await api.get("/api/state").expect(200);
  expect(state.text).not.toContain(digest);
  expect(state.headers["access-control-allow-origin"]).toBeUndefined();
  const result = await consume().expect(204).expect("Cache-Control", "no-store");
  expect(result.headers["access-control-allow-origin"]).toBeUndefined();
  await consume().expect(403);
  await post().send(digest).expect(403);
});

it("requires explicit sample access and a canonical viewer", async () => {
  for (const [enabled, origin] of [["", viewer], ["true", viewer], ["1", viewer + "/"]] as const) {
    const { post, consume } = await dashboard(enabled, origin);
    await post().send(digest).expect(404);
    await consume().expect(404);
  }
});

it("rejects malformed or unpaired registrations without allowing cross-origin reads", async () => {
  const { api, post, consume } = await dashboard();
  for (const attempt of [
    post().unset("Origin"), post().set("Origin", "http://[::1]:41235"),
    post().set("Host", "127.0.0.1:1"), post().set("Host", "localhost"),
    post().set("Authorization", "Bearer synthetic"), post().set("Origin", viewer),
    post().unset("X-Sam-Viewer-Origin"), post().set("X-Sam-Viewer-Origin", "http://[::1]:41235"),
    api.post(access).type("text/plain").set("Origin", viewer),
    post(access + "?extra=1"), post(access + "/"), post(access.toUpperCase()), post().type("application/json"),
  ]) {
    const response = await attempt.send(digest).expect(403).expect("Cache-Control", "no-store");
    expect(response.headers["access-control-allow-origin"]).toBeUndefined();
  }
  for (const invalid of ["", digest.slice(1), digest.toUpperCase(), digest + "a"]) {
    await post().send(invalid).expect(403);
  }
  await api.get(access).set("Origin", viewer).expect(403);
  await consume().expect(403);
});

it("requires the server header and matching origin on redemption", async () => {
  const { post, consume, api } = await dashboard();
  await post().send(digest).expect(204);
  await post(redeem).send(digest).expect(403);
  await consume().set("Origin", "http://[::1]:41235").expect(403);
  await consume().set("Cookie", "session=synthetic").expect(403);
  await consume().set("Authorization", "Bearer synthetic").expect(403);
  const preflight = await api.options(redeem).set("Origin", viewer).expect(403);
  expect(preflight.headers["access-control-allow-origin"]).toBeUndefined();
  await consume().expect(204);
});

it("expires a challenge even after a duplicate registration", async () => {
  const { post, consume } = await dashboard();
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => { clock.mockRestore(); });
  await post().send(digest).expect(204);
  clock.mockReturnValue(now + 14000);
  await post().send(digest).expect(403);
  clock.mockReturnValue(now + 15000);
  await consume().expect(403);
});
