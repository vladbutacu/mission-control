import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { expect, it, onTestFinished, vi } from "vitest";
import { startPrivateViewer } from "../src/assistant/service/viewer.ts";

const health = { protocol: 1, epoch: "worker", coverage: "synthetic", lastSuccess: null, mode: "ready" } as const;

async function dashboard(handle: RequestListener) {
  const server = createServer(handle).listen(0, "127.0.0.1");
  onTestFinished(() => { server.close(); server.closeAllConnections(); });
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error("No dashboard address");
  return "http://127.0.0.1:" + address.port;
}

async function setup(sample = true) {
  const sampleChat = vi.fn(async () => "No inference on open");
  const viewer = await startPrivateViewer({
    health: async () => health, read: async () => ({ health, items: [] }),
    exited: new Promise<never>(() => {}), subscribe: () => () => {},
  }, sample ? { sampleChat } : {});
  onTestFinished(viewer.stop);
  function post(path: string, token: string, origin = viewer.origin) {
    return fetch(viewer.origin + "/v1/" + path, {
      method: "POST", headers: { Origin: origin, Authorization: "Bearer " + token },
    });
  }
  return { viewer, sampleChat, post };
}

it("allows only the paired dashboard to frame the viewer document", async () => {
  const { viewer } = await setup();
  const headers = { "Sec-Fetch-Dest": "iframe" };
  const standalone = await fetch(viewer.origin, { headers });
  expect(standalone.status).toBe(404);
  expect(standalone.headers.get("content-security-policy")).toContain("frame-ancestors 'none';");

  const parent = "http://127.0.0.1:48211";
  viewer.pairDashboard(parent);
  const embedded = await fetch(viewer.origin, { headers });
  expect(embedded.headers.get("content-security-policy")).toContain("frame-ancestors " + parent + ";");
  expect(embedded.headers.get("cache-control")).toBe("no-store");
  const api = await fetch(viewer.origin + "/v1/dashboard");
  expect(api.headers.get("content-security-policy")).toContain("frame-ancestors 'none';");
  const script = await fetch(viewer.origin + "/viewer.js", { headers });
  expect(script.status).toBe(404);
});

it("opens a sample session through its paired dashboard without sending credentials or content", async () => {
  const { viewer, sampleChat, post } = await setup();
  const proof = randomBytes(32).toString("hex");
  const digest = createHash("sha256").update(proof).digest("hex");
  const requests: unknown[] = [];
  const origin = await dashboard((req, res) => {
    let body = "";
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => {
      requests.push([req.method, req.url, req.headers.origin, req.headers["x-sam-viewer"],
        req.headers["content-type"], req.headers.authorization, req.headers.cookie, body]);
      res.writeHead(body === digest && requests.length === 1 ? 204 : 403).end();
    });
  });
  viewer.pairDashboard(origin);
  const info = await fetch(viewer.origin + "/v1/dashboard");
  expect(info.headers.get("cache-control")).toBe("no-store");
  expect(info.headers.get("content-security-policy")).toContain("connect-src 'self' " + origin + "/api/assistant/access;");
  expect(await info.json()).toEqual({ origin });
  const result = await post("session", proof);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("no-store");
  expect(requests).toEqual([["POST", "/api/assistant/access/redeem", viewer.origin, "1", "text/plain", undefined, undefined, digest]]);
  const { token, expiresAt } = await result.json();
  expect(token).not.toBe(proof);
  expect(expiresAt).toBeGreaterThan(Date.now());
  expect(expiresAt).toBeLessThanOrEqual(Date.now() + 300000);
  expect((await post("inbox", token)).status).toBe(200);
  expect((await post("inbox", proof)).status).toBe(401);
  expect((await post("session", proof)).status).toBe(401);
  expect(sampleChat).not.toHaveBeenCalled();
});

it("allows pairing once on a sample viewer and never mixes entry methods", async () => {
  const local = "http://127.0.0.1:48211";
  const { viewer, post } = await setup();
  const ordinary = await setup(false);
  expect(() => ordinary.viewer.pairDashboard(local)).toThrow();
  expect((await fetch(viewer.origin + "/v1/dashboard")).status).toBe(404);
  expect((await post("session", "a".repeat(64))).status).toBe(401);
  for (const invalid of ["http://localhost:3728", "https://127.0.0.1:12", "http://127.0.0.1:80", local + "/",
    local + "?extra", local + "#fragment", "http://127.0.0.1:0722", "http://127.0.0.1:65536", viewer.origin]) {
    expect(() => viewer.pairDashboard(invalid)).toThrow();
  }
  viewer.pairDashboard(local);
  expect(() => viewer.pairDashboard(local)).toThrow();
  expect(() => viewer.issueGrant()).toThrow();
  expect((await post("unlock", "a".repeat(64))).status).toBe(401);
  const legacy = await setup();
  legacy.viewer.issueGrant();
  expect(() => legacy.viewer.pairDashboard(local)).toThrow();
});

it("refuses redirects, invalid proofs, changed origins and failed redemptions", async () => {
  const { viewer, post } = await setup();
  const received = vi.fn();
  const redirect = await dashboard((_, res) => { received(); res.writeHead(204).end(); });
  let calls = 0;
  const origin = await dashboard((_, res) => {
    res.writeHead(++calls === 1 ? 307 : 200, { Location: redirect }).end();
  });
  viewer.pairDashboard(origin);
  const value = "a".repeat(64);
  expect((await post("session", value, origin)).status).toBe(403);
  expect((await post("session", value.slice(1))).status).toBe(401);
  expect((await post("session", value.toUpperCase())).status).toBe(401);
  expect(calls).toBe(0);
  expect((await post("session", value)).status).toBe(401);
  expect((await post("session", value)).status).toBe(401);
  expect(calls).toBe(2);
  expect(received).not.toHaveBeenCalled();
});

it("drops a pending dashboard redemption when the laptop sleeps", async () => {
  const { viewer, post } = await setup();
  const now = Date.now();
  const time = vi.spyOn(Date, "now").mockReturnValue(now);
  onTestFinished(() => time.mockRestore());
  const origin = await dashboard((_, res) => {
    time.mockReturnValue(now + 6000);
    res.writeHead(204).end();
  });
  viewer.pairDashboard(origin);
  expect((await post("session", "a".repeat(64))).status).toBe(401);
});

it("serves the memory graph and shared chart renderer as viewer scripts", async () => {
  const { viewer } = await setup();
  const entry = await fetch(viewer.origin + "/viewer.js");
  expect([200, 503]).toContain(entry.status);
  for (const name of ["memory-plot.js", "installSVGRenderer.js"]) {
    const response = await fetch(viewer.origin + "/" + name);
    // A clean checkout has no viewer build yet. Known assets then return 503.
    expect(response.status).toBe(entry.status);
    if (entry.ok) expect(response.headers.get("content-type")).toContain("text/javascript");
  }
  expect((await fetch(viewer.origin + "/unknown.js")).status).toBe(404);
});
