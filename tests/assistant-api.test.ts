import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { vi } from "vitest";

import { withFileLock } from "../src/core/infra/fs.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

describe("Assistant simulation", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "assistant-api-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  function client(flag?: string) {
    vi.stubEnv("HARNESS_SAM_SIMULATION", flag);
    return request(createServer({ root, testMode: true }));
  }

  it("keeps the simulation shell local without changing normal sessions", async () => {
    await writeFile(path.join(root, "index.html"), "<title>Fixture</title>");
    for (const enabled of ["1", "0"]) {
      vi.stubEnv("HARNESS_SAM_SIMULATION", enabled);
      const response = await request(createServer({ root, staticDir: root, testMode: true })).get("/").expect(200);
      const policy = response.headers["content-security-policy"];
      if (enabled === "1") {
        expect(policy).toContain("default-src 'self'");
        expect(policy).toContain("style-src 'self' 'unsafe-inline'");
        expect(policy).not.toContain("https:");
      } else {
        expect(policy).toBeUndefined();
      }
    }
  });

  it("keeps the restricted simulation document separate from the paired viewer", async () => {
    await writeFile(path.join(root, "index.html"), "<title>Fixture</title>");
    vi.stubEnv("HARNESS_SAM_SIMULATION", "1");
    vi.stubEnv("HARNESS_SAM_SAMPLE_ACCESS", "1");
    const viewer = "http://[::1]:41234";
    for (const candidate of [viewer, viewer + "/other"]) {
      vi.stubEnv("HARNESS_SAM_VIEWER_ORIGIN", candidate);
      const api = request(createServer({ root, staticDir: root, testMode: true }));
      const normal = await api.get("/").expect(200);
      const simulation = await api.get("/?simulation=1").expect(200);
      const policy = simulation.headers["content-security-policy"];
      expect(policy).toContain("default-src 'self'");
      expect(policy).not.toContain("frame-src");
      if (candidate === viewer) expect(normal.headers["content-security-policy"]).toBeUndefined();
      else expect(normal.headers["content-security-policy"]).toBe(policy);
    }
  });

  it.each([undefined, "true", "0"])("keeps the simulation absent with flag %s", async (flag) => {
    const api = client(flag);
    await api.get("/api/assistant").expect(404);
    const state = await api.get("/api/state").expect(200);
    expect(state.headers["x-sam-simulation"]).toBeUndefined();
  });

  it("advertises a project-independent simulation with versioned evidence", async () => {
    const api = client("1");
    const state = await api.get("/api/state").expect(200).expect("X-Sam-Simulation", "1");
    expect(state.body).not.toHaveProperty("assistant");
    const response = await api.get("/api/assistant").expect(200).expect("Cache-Control", "no-store");
    expect(response.body).toMatchObject({
      version: 1, authorized: true, mode: "simulation",
      observations: [
        { source: "email", resource: "delivery", revision: 1, value: "10:00–11:30" },
        { source: "calendar", resource: "appointment", revision: 1, value: "11:00–12:00" }
      ],
      proposal: {
        id: "delivery", revision: 1, title: "Garden delivery", destination: "delivery@example.com",
        evidence: [{ resource: "delivery", revision: 1 }, { resource: "appointment", revision: 1 }],
        consequence: ["Overlap", "11:00–11:30"], mode: "simulation", state: "pending"
      },
      scope: { surfaceId: "answer1", revision: 1, refs: ["r0", "r1", "r2"] },
      rows: [{ label: "New delivery time" }, { label: "Dentist booked" }, { label: "Overlap" }]
    });
    const { raw } = response.body as { raw: string };
    expect(JSON.parse(raw)).toEqual({
      version: "1.0",
      createSurface: {
        surfaceId: "answer1", catalogId: "urn:mission-control:sam:1",
        components: [
          { id: "root", component: "Column", children: ["part0", "part1"] },
          { id: "part0", component: "Comparison", refs: ["r0", "r1"] },
          { id: "part1", component: "Preview", refs: ["r2"] }
        ]
      }
    });
  });

  it("guards the fixture and exposes no decision endpoint", async () => {
    const api = client("1");
    await api.get("/api/assistant").set("Host", "other.example").expect(403);
    await api.post("/api/assistant/cancel").send({}).expect(404);
    await api.post("/api/assistant").send({ decision: "approve" }).expect(404);
    await api.post("/api/assistant/feedback").send({ decision: "approve" }).expect(404);
  });

  function ratings() {
    vi.stubEnv("HARNESS_SAM_FEEDBACK", "1");
    return client("1");
  }

  const endpoint = "/api/assistant/feedback";
  function vote(api: ReturnType<typeof client>, body: object) {
    return api.post(endpoint).set("Host", "localhost:4827").set("Origin", "http://localhost:4827").send(body);
  }

  async function ballot(api: ReturnType<typeof client>) {
    const { body } = await api.get("/api/assistant").expect(200);
    expect(body.feedback).toMatchObject({ sessionId: expect.any(String), receipt: null });
    return { version: 1, sessionId: body.feedback.sessionId, requestId: randomUUID(),
      proposalId: "delivery", expectedRevision: 1, decision: "would_approve" };
  }

  it.each(["due", "expired", "cancelled"])("checks deferred advice after sleep: %s", async outcome => {
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    try {
      const api = ratings();
      const body = await ballot(api);
      const defer = { ...body, decision: "defer", zone: "Europe/Amsterdam", wakeAt: "2026-12-17T08:15:00.000Z" };
      for (const patch of [{ zone: "UTC" }, { wakeAt: "09:15" }, { wakeAt: "2026-12-17T09:00:00.000Z" }, { notify: true }]) {
        await vote(api, { ...defer, ...patch }).expect(422);
      }
      const { body: accepted } = await vote(api, defer).expect(200);
      await vote(api, { ...defer, wakeAt: "2026-12-17T08:30:00.000Z" }).expect(409);
      await vote(api, { ...body, requestId: randomUUID() }).expect(409);
      expect((await ratings().get("/api/assistant").expect(200)).body.proposal.state).toBe("deferred");
      if (outcome === "cancelled") {
        await api.post("/api/assistant/cancel").set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
          .send({ version: 1, sessionId: body.sessionId, occurrence: "appointment1", expectedRevision: 1 }).expect(200);
      }
      clock.mockReturnValue(start + (outcome === "expired" ? 55 : 10) * 60000);
      await vote(api, { ...defer, sessionId: randomUUID() }).expect(401);
      const stored = JSON.parse(await readFile(path.join(root, "data/state/sam-feedback.json"), "utf8"));
      expect(stored.wake.consumedAt).toBeNull();
      await vote(api, { ...body, requestId: randomUUID() }).expect(409);
      const { body: after } = await ratings().get("/api/assistant").expect(200);
      expect(after.proposal.state).toBe(outcome === "due" ? "pending" : outcome === "expired" ? "expired" : "withdrawn");
      expect(after.feedback.wake.consumedAt).toBe(outcome === "due" ? defer.wakeAt : null);
      clock.mockReturnValue(start + (outcome === "expired" ? 60 : 11) * 60000);
      await vote(api, defer).expect(200, accepted);
      expect((await ratings().get("/api/assistant").expect(200)).body.feedback.wake).toEqual(after.feedback.wake);
      await vote(api, body).expect(409);
      await vote(api, { ...body, requestId: randomUUID() }).expect(outcome === "due" ? 200 : 409);
      expect((await ratings().get("/api/assistant").expect(200)).body.feedback.wake).toEqual(after.feedback.wake);
    } finally { clock.mockRestore(); }
  });

  it("blocks stale feedback across servers after a synthetic cancellation", async () => {
    const api = ratings();
    const body = await ballot(api);
    const cancel = (patch = {}) => ratings().post("/api/assistant/cancel")
      .set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
      .send({ version: 1, sessionId: body.sessionId, occurrence: "appointment1", expectedRevision: 1, ...patch });
    await api.post("/api/assistant/cancel").send({}).expect(403);
    await cancel({ sessionId: randomUUID() }).expect(401);
    await cancel({ execute: true }).expect(422);
    await cancel({ occurrence: "other" }).expect(409);
    await cancel({ expectedRevision: 2 }).expect(409);
    const { body: withdrawal } = await cancel().expect(200);
    expect(withdrawal).toMatchObject({ supersededRevision: 1, revision: 2, blocked: true });
    const file = path.join(root, "data/state/sam-feedback.json");
    const saved = await readFile(file, "utf8");
    await vote(api, body).expect(409, { error: "stale_proposal" });
    const { body: latest } = await ratings().get("/api/assistant").expect(200);
    expect(latest.feedback).toEqual({ sessionId: body.sessionId, receipt: null, withdrawal });
    expect(latest.proposal).toMatchObject({ state: "withdrawn", revision: 2 });
    expect(latest.observations[1]).toMatchObject({ tombstone: true, revision: 2 });
    expect(JSON.stringify(latest)).not.toMatch(/Could you deliver|delivery@example|Preview/);
    await vote(api, body).expect(409);
    await vote(api, { ...body, expectedRevision: 2 }).expect(409);
    expect(await readFile(file, "utf8")).toEqual(saved);
  });

  it("retains a historical rating without reviving the withdrawn proposal", async () => {
    const api = ratings();
    const body = await ballot(api);
    const { body: receipt } = await vote(api, body).expect(200);
    await api.post("/api/assistant/cancel").set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
      .send({ version: 1, sessionId: body.sessionId, occurrence: "appointment1", expectedRevision: 1 }).expect(200);
    await vote(api, body).expect(200, receipt);
    await vote(api, { ...body, decision: "dismiss" }).expect(409);
    await vote(api, { ...body, requestId: randomUUID() }).expect(409);
    const { body: data } = await ratings().get("/api/assistant").expect(200);
    expect(data.feedback.receipt).toEqual(receipt);
    expect(data.proposal.state).toBe("withdrawn");
  });

  it("keeps one local rating after double tap, lost response, conflicting retry and restart", async () => {
    const api = ratings();
    const body = await ballot(api);
    const replies = await Promise.all([vote(api, body).expect(200), vote(api, body).expect(200)]);
    const receipt = replies[0]!.body;
    expect(receipt).toEqual({ ...body, receivedAt: expect.any(String) });
    expect(replies[1]!.body).toEqual(receipt);
    const restarted = ratings();
    await vote(restarted, body).expect(200, receipt);
    await vote(restarted, { ...body, decision: "dismiss" }).expect(409);
    await vote(restarted, { ...body, requestId: randomUUID() }).expect(409);
    const { body: data } = await restarted.get("/api/assistant").expect(200);
    expect(data.feedback.receipt).toEqual(receipt);
    expect(data.proposal.state).toBe("rated");
  });

  it("rejects foreign, executable, unbound and stale feedback before accepting dismissal", async () => {
    const api = ratings();
    const body = await ballot(api);
    await api.post(endpoint).set("Host", "other.example").send(body).expect(403);
    await api.post(endpoint).send(body).expect(403);
    await api.post(endpoint).set("Host", "localhost:4827").set("Origin", "http://localhost:9999").send(body).expect(403);
    for (const patch of [{ decision: "send" }, { version: 2 }, { requestId: "bad" }, { execute: true }]) {
      await vote(api, { ...body, ...patch }).expect(422);
    }
    await vote(api, { ...body, sessionId: randomUUID() }).expect(401);
    await vote(api, { ...body, expectedRevision: 2 }).expect(409);
    await vote(api, { ...body, proposalId: "other" }).expect(409);
    await vote(api, { ...body, decision: "dismiss" }).expect(200);
    expect((await api.get("/api/assistant")).body.proposal.state).toBe("rejected");
  });

  it("isolates sessions and refuses a root symlink outside the temporary directory", async () => {
    const first = ratings();
    const body = await ballot(first);
    const other = await mkdtemp(path.join(tmpdir(), "other-assistant-"));
    try {
      await ensureHarnessRepository(other);
      const second = request(createServer({ root: other, testMode: true }));
      await vote(second, body).expect(401);
      await ballot(second);
      await ballot(first);
      vi.stubEnv("TMPDIR", root);
      const link = path.join(root, "escape");
      await symlink(other, link);
      const denied = request(createServer({ root: link, testMode: true }));
      expect((await denied.get("/api/assistant").expect(200)).body.feedback).toBeUndefined();
      await vote(denied, body).expect(404);
    } finally {
      await rm(other, { recursive: true, force: true });
    }
  });

  it("serializes simultaneous opposing votes from separate servers", async () => {
    const first = ratings();
    const body = await ballot(first);
    const other = { ...body, requestId: randomUUID(), decision: "dismiss" };
    const replies = await Promise.all([vote(first, body), vote(ratings(), other)]);
    expect(replies.map(response => response.status).sort()).toEqual([200, 409]);
    const winner = replies.find(response => response.status === 200)!;
    expect((await first.get("/api/assistant")).body.feedback.receipt).toEqual(winner.body);
  });

  it.each(["GET", "POST"])("releases the %s lease after a genuine disconnect", async method => {
    const body = await ballot(ratings());
    const writers = () => readdir(path.join(root, "data/state/.backup-writers"));
    await vi.waitFor(async () => expect(await writers()).toEqual([]));
    const server = createServer({ root, testMode: true }).listen(0, "127.0.0.1");
    try {
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing port");
      const origin = `http://127.0.0.1:${address.port}`;
      const file = "data/state/sam-feedback.json";
      await withFileLock(root, file, async () => {
        const closed = new Promise<void>(resolve => server.once("request", (_req, res) => res.once("close", resolve)));
        const controller = new AbortController();
        const response = fetch(origin + (method === "GET" ? "/api/assistant" : endpoint), {
          method, headers: { origin, "content-type": "application/json" }, signal: controller.signal,
          ...(method === "POST" ? { body: JSON.stringify(body) } : {})
        });
        await vi.waitFor(async () => expect(await writers()).toHaveLength(1));
        controller.abort();
        await expect(response).rejects.toMatchObject({ name: "AbortError" });
        await closed;
      });
      await vi.waitFor(async () => expect(await writers()).toEqual([]));
      if (method === "POST") {
        const saved = JSON.parse(await readFile(path.join(root, file), "utf8"));
        expect(saved.receipt).toMatchObject(body);
      }
    } finally {
      server.close();
    }
  });

  it("fails closed on a corrupt receipt", async () => {
    const api = ratings();
    const body = await ballot(api);
    await writeFile(path.join(root, "data/state/sam-feedback.json"), "invalid");
    await vote(api, body).expect(503);
    await api.get("/api/assistant").expect(503);
  });
});
