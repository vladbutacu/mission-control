import { Server } from "node:net";
import { expect, it, onTestFinished, vi } from "vitest";
import * as host from "../src/assistant/service/supervisor.ts";

const health = { protocol: 1, epoch: "fixture", mode: "ready", coverage: "synthetic", lastSuccess: null } as const;
const snapshot = { health, items: [{ id: "m", revision: 1, text: "Delivery", note: "Check timing" }] };

async function launch(read = async () => snapshot) {
  let update = () => {};
  const viewer = await host.startPrivateViewer({
    exited: new Promise<void>(() => {}), health: async () => health, read,
    subscribe(listener: () => void) { update = listener; return () => { update = () => {}; }; },
  });
  onTestFinished(viewer.stop);
  const { origin } = viewer;
  function post(path: string, credential = "", source: string | null = origin) {
    return fetch(origin + "/v1/" + path, { method: "POST", headers: {
      ...(source ? { Origin: source } : {}), ...(credential ? { Authorization: "Bearer " + credential } : {}),
    } });
  }
  async function unlock() {
    const response = await post("unlock", viewer.issueGrant().code);
    expect(response.status).toBe(200);
    return await response.json() as { token: string; expiresAt: number };
  }
  return { ...viewer, post, unlock, update: () => update() };
}

it("enforces origin, one-use redemption and separate revocation for two private clients", async () => {
  expect(host).toHaveProperty("startPrivateViewer");
  const { post, issueGrant, unlock, origin } = await launch();
  expect((await post("inbox")).status).toBe(401);
  const { code } = issueGrant();
  for (const candidate of [null, "http://127.0.0.1:4827", "http://[::1]:1", "null"]) {
    expect((await post("unlock", code, candidate)).status).toBe(403);
  }
  const first = await post("unlock", code);
  const { token } = await first.json() as { token: string };
  expect(first.headers.get("set-cookie")).toBeNull();
  expect(first.headers.get("cache-control")).toBe("no-store");
  expect((await post("unlock", code)).status).toBe(401);
  const other = await unlock();
  expect((await post("lock", token, null)).status).toBe(403);
  expect((await post("inbox", token, origin + "0")).status).toBe(403);
  expect((await post("lock", token)).status).toBe(204);
  expect((await post("inbox", token)).status).toBe(401);
  expect(await (await post("inbox", other.token)).json()).toEqual(snapshot);
});

it("closes partial startup on worker exit during listen and on subscription failure", async () => {
  const listen = vi.spyOn(Server.prototype, "listen");
  onTestFinished(() => { for (const server of listen.mock.instances) if (server instanceof Server && server.listening) server.close(); });
  for (const interrupt of [true, false]) {
    let stop!: () => void;
    const exited = new Promise<void>(resolve => { stop = resolve; });
    const starting = host.startPrivateViewer({
      exited, read: async () => snapshot,
      health: async () => {
        if (interrupt) queueMicrotask(stop);
        return health;
      },
      subscribe() { throw Error("No stream"); },
    });
    await expect(starting).rejects.toThrow(interrupt ? "stopped" : "No stream");
    expect((listen.mock.instances.at(-1) as Server).listening).toBe(false);
  }
});

it("revalidates before sending a delayed read after Lock", async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const result = new Promise<void>(resolve => { release = resolve; });
  const { post, unlock } = await launch(async () => { entered(); await result; return snapshot; });
  const { token } = await unlock();
  const response = post("inbox", token);
  await started;
  expect((await post("lock", token)).status).toBe(204);
  release();
  const denied = await response;
  expect(denied.status).toBe(401);
  expect(await denied.text()).toBe("");
});

it("reconnects with a valid token and streams only invalidations until locked", async () => {
  const { post, unlock, update, origin } = await launch();
  expect((await post("updates")).status).toBe(401);
  const { token } = await unlock();
  expect((await fetch(origin + "/", { headers: { "Sec-Fetch-Dest": "iframe" } })).status).toBe(404);
  const unknown = await fetch(origin + "/v1/inbox", { headers: { Cookie: "token=" + token } });
  expect(unknown.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
  expect(unknown.status).toBe(404);
  for (const final of [false, true]) {
    const response = await post("updates", token);
    const reader = response.body!.getReader();
    for (const next of [false, true]) {
      if (next) update();
      const { value } = await reader.read();
      expect(new TextDecoder().decode(value)).toBe("update\n");
    }
    if (final) {
      expect((await post("lock", token)).status).toBe(204);
      expect((await reader.read()).done).toBe(true);
    } else await reader.cancel();
  }
  expect((await post("updates", token)).status).toBe(401);
});

it("expires grants and sessions by host time and revokes both after sleep", async () => {
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const { issueGrant, post, unlock, stop } = await launch();
    const grant = issueGrant();
    vi.advanceTimersByTime(60000);
    expect((await post("unlock", grant.code)).status).toBe(401);
    const first = await unlock();
    vi.advanceTimersByTime(300000);
    expect((await post("inbox", first.token)).status).toBe(401);
    const second = await unlock();
    const pending = issueGrant();
    vi.setSystemTime(Date.now() + 6000);
    expect((await post("inbox", second.token)).status).toBe(401);
    expect((await post("unlock", pending.code)).status).toBe(401);
    await stop();
    expect(issueGrant).toThrow("stopped");
  } finally { vi.useRealTimers(); }
});

it("keeps viewer tokens bound to one listener and rejects query and body variants", async () => {
  const first = await launch();
  const second = await launch();
  const { code } = first.issueGrant();
  expect((await second.post("unlock", code)).status).toBe(401);
  const { token } = await first.unlock();
  expect((await second.post("inbox", token)).status).toBe(401);
  expect((await first.post("inbox?extra=1", token)).status).toBe(404);
  const payload = await fetch(first.origin + "/v1/inbox", {
    method: "POST", headers: { Origin: first.origin, Authorization: "Bearer " + token }, body: "extra",
  });
  expect(payload.status).toBe(422);
  const cookie = await fetch(first.origin + "/v1/inbox", {
    method: "POST", headers: { Origin: first.origin, Cookie: "authorization=" + token },
  });
  expect(cookie.status).toBe(401);
  expect((await first.post("inbox", token)).status).toBe(200);
});
