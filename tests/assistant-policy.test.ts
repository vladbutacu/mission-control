import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

describe("Assistant inbox action policy", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "assistant-policy-"));
    await ensureHarnessRepository(root);
    vi.stubEnv("HARNESS_SAM_SIMULATION", "1");
    vi.stubEnv("HARNESS_SAM_FEEDBACK", "1");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function setup() {
    const api = request(createServer({ root, testMode: true }));
    const { body } = await api.get("/api/assistant").expect(200);
    const input = { version: 1, operation: "preview", sessionId: body.feedback.sessionId,
      proposalId: body.proposal.id, expectedRevision: body.proposal.revision };
    const post = (change: object) => api.post("/api/assistant/action")
      .set("Host", "localhost:4827").set("Origin", "http://localhost:4827").send({ ...input, ...change });
    return { api, post, input };
  }

  it("denies unregistered operations and authority smuggling before issuing a preview", async () => {
    const { post } = await setup();
    const matrix = [
      { script: "noop()" }, { operation: "unknown" }, { project: "*" }, { version: 0 },
      { policy: { quota: 10 } }, { tool: { operation: "confirm" } }, { operation: "install" },
      { operation: "register" }, { grant: true }, { operation: "confirm", approved: true },
    ];
    for (const invalid of matrix) {
      const result = await post(invalid);
      expect.soft(result.status, JSON.stringify(invalid)).toBe(422);
      expect.soft(result.body.confirmationId).toBeUndefined();
    }
  });

  const record = () => path.join(root, "data/state/sam-local-draft.json");
  const read = async () => JSON.parse(await readFile(record(), "utf8"));

  it("only saves the exact server preview once, including concurrent confirmations and restart", async () => {
    const { post, input } = await setup();
    await post({ operation: "confirm", confirmationId: randomUUID() }).expect(403);
    await expect(read()).rejects.toMatchObject({ code: "ENOENT" });
    const { body: { confirmationId, ...preview } } = await post({}).expect(200);
    expect(preview).toMatchObject({ destination: "delivery@example.com", revision: input.expectedRevision });
    expect(await read()).toMatchObject({ status: "pending" });
    const confirm = { operation: "confirm", confirmationId };
    await post({ ...confirm, detail: "altered" }).expect(422);
    await post({ ...confirm, expectedRevision: 2 }).expect(409);
    await post({ ...confirm, proposalId: "*" }).expect(409);
    await post({ ...confirm, sessionId: randomUUID() }).expect(401);
    const results = await Promise.all([post(confirm), post(confirm)]);
    expect(results.find(r => r.status === 200)?.body).toEqual({ status: "saved", confirmationId });
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const saved = await read();
    expect(saved).toMatchObject({ status: "saved", preview, policyDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const restarted = await setup();
    await restarted.post(confirm).expect(409);
    await restarted.post({}).expect(409);
    expect(await read()).toEqual(saved);
  });

  it("invalidates old previews, cancelled previews and changed bindings", async () => {
    const { post } = await setup();
    const next = async () => (await post({}).expect(200)).body.confirmationId;
    const first = await next();
    const second = await next();
    await post({ operation: "confirm", confirmationId: first }).expect(403);
    await post({ operation: "cancel", confirmationId: second }).expect(200, { status: "cancelled", confirmationId: second });
    await post({ operation: "confirm", confirmationId: second }).expect(403);
    const third = await next();
    await writeFile(record(), JSON.stringify({ ...await read(), policyDigest: "obsolete" }));
    await post({ operation: "confirm", confirmationId: third }).expect(403);
    expect((await read()).status).toBe("pending");
  });

  it("expires after two minutes even when the underlying proposal remains pending", async () => {
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now);
    try {
      const { post } = await setup();
      const { body } = await post({}).expect(200);
      clock.mockReturnValue(now + 120_000);
      await post({ operation: "confirm", confirmationId: body.confirmationId }).expect(403);
      await post({}).expect(200);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps a local rating separate and invalidates the outstanding confirmation", async () => {
    const { api, post, input } = await setup();
    const { body } = await post({}).expect(200);
    const { sessionId, proposalId, expectedRevision } = input;
    await api.post("/api/assistant/feedback").set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
      .send({ version: 1, sessionId, proposalId, expectedRevision, requestId: randomUUID(), decision: "would_approve" })
      .expect(200);
    await post({ operation: "confirm", confirmationId: body.confirmationId }).expect(409);
    expect((await read()).status).toBe("pending");
  });

  it("rejects foreign origins, disabled sessions and revoked authority", async () => {
    const { api, post, input } = await setup();
    const { body } = await post({}).expect(200);
    await api.post("/api/assistant/action").set("Host", "localhost:4827").set("Origin", "http://localhost:2222")
      .send({ ...input, operation: "confirm", confirmationId: body.confirmationId }).expect(403);
    vi.stubEnv("HARNESS_SAM_FEEDBACK", "0");
    await request(createServer({ root, testMode: true })).post("/api/assistant/action").send(input).expect(404);
    await post({ operation: "confirm", confirmationId: body.confirmationId }).expect(403);
    expect((await read()).status).toBe("pending");
  });
});
