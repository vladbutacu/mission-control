import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

const endpoint = "/api/assistant/open-review";
const grant = {
  enrollment: randomUUID(), resource: randomUUID(), generation: 1,
  projectId: randomUUID(), taskId: randomUUID(), expiresAt: Date.now() + 600_000,
};
const task = {
  id: grant.taskId, projectId: grant.projectId, title: "PRIVATE_ENGINEERING_CANARY",
  updatedAt: "2026-01-03T00:00:00.000Z", reviewState: "none", turnCount: 1, messages: [],
  workflowRun: { workflowId: "code-feature", currentStepId: "review", completedSteps: [], stepApprovals: {} },
};
let root: string;
const state = (file: string) => join(root, "data/state", file + ".json");
const seed = (item: object) => writeFile(state("tasks"), JSON.stringify([item]));
const enroll = (item: object) => writeFile(state("sam-engineering"), JSON.stringify(item));
const client = () => request(createServer({ root, testMode: true }));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-review-"));
  await ensureHarnessRepository(root);
  await seed(task);
  await enroll(grant);
  for (const flag of ["SIMULATION", "FEEDBACK", "ENGINEERING"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function inbox() {
  const api = client();
  const { body } = await api.get("/api/assistant").expect(200);
  const choice = body.engineering;
  const input = { version: 1, sessionId: body.feedback.sessionId, choice };
  const open = (changes = {}) => api.post(endpoint).set("Host", "localhost:4827")
    .set("Origin", "http://localhost:4827").send({ ...input, ...changes });
  return { api, body, choice, input, open };
}

it("retracts a resolved review and rejects forged approval or a private instruction", async () => {
  const { api, open, body, choice } = await inbox();
  const before = await readFile(state("tasks"));
  const privateState = await readFile(state("sam-feedback"));
  const forged = await open({ approve: true });
  const replay = await open({ instruction: body.proposal.detail });
  expect(await readFile(state("tasks"))).toEqual(before);
  await seed({ ...task, resolution: "completed", updatedAt: "2026-01-04T00:00:00.000Z" });
  const stale = await open();
  const latest = await api.get("/api/assistant").expect(200);
  expect(latest.body.engineering).toBeUndefined();
  expect(latest.body.proposal).toEqual(body.proposal);
  expect(await readFile(state("sam-feedback"))).toEqual(privateState);
  expect({ choice, forged: forged.status, replay: replay.status, stale: stale.status }).toEqual({
    choice: { source: "engineering", target: grant.resource, revision: Date.parse(task.updatedAt),
      mapping: expect.stringMatching(/^[a-f0-9]{64}$/) },
    forged: 422, replay: 422, stale: 409,
  });
});

it("maps only the current review to the native task without changing the store", async () => {
  const { open, body, choice } = await inbox();
  const before = await readFile(state("tasks"));
  const text = JSON.stringify(body);
  for (const secret of [grant.taskId, grant.projectId, task.title]) expect(text).not.toContain(secret);
  await open({ sessionId: randomUUID() }).expect(401);
  await open({ choice: { ...choice, approval: true } }).expect(422);
  await open({ choice: { ...choice, target: randomUUID() } }).expect(409);
  await open({ choice: { ...choice, revision: choice.revision + 1 } }).expect(409);
  await open({ choice: { ...choice, mapping: "0".repeat(64) } }).expect(409);
  await open().expect(200, { taskId: task.id });
  await open().expect(409);
  expect(await readFile(state("tasks"))).toEqual(before);
});

it.each(["revoked", "project", "generation", "workflow", "reviewed", "revision", "expired", "restart"])(
  "rejects a stale mapping after %s", async change => {
    const { api, open, input } = await inbox();
    expect(input.choice).toBeDefined();
    if (change === "revoked") vi.stubEnv("HARNESS_SAM_ENGINEERING", "0");
    if (change === "project") await seed({ ...task, projectId: randomUUID() });
    if (change === "generation") await enroll({ ...grant, generation: 2 });
    if (change === "expired") await enroll({ ...grant, expiresAt: Date.now() - 1 });
    if (change === "reviewed") await seed({ ...task, reviewState: "approved" });
    if (change === "revision") await seed({ ...task, updatedAt: "2026-01-03T00:01:00.000Z" });
    if (change === "workflow") {
      const file = join(root, "workflows/code-feature.yml");
      await writeFile(file, (await readFile(file, "utf8")).replace("name: Code Feature", "name: Changed"));
    }
    if (change === "restart") {
      await client().post(endpoint).set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
        .send(input).expect(409);
      return;
    }
    await open().expect(409);
    const latest = await api.get("/api/assistant").expect(200);
    if (change === "revision") expect(latest.body.engineering.revision).toBeGreaterThan(input.choice.revision);
    else expect(latest.body.engineering).toBeUndefined();
  });

it("keeps the route off by default and rejects a different browser origin", async () => {
  const { api, input } = await inbox();
  await api.post(endpoint).set("Host", "localhost:4827").set("Origin", "http://localhost:8888").send(input).expect(403);
  vi.stubEnv("HARNESS_SAM_ENGINEERING", undefined);
  const disabled = client();
  expect((await disabled.get("/api/assistant")).body.engineering).toBeUndefined();
  await disabled.post(endpoint).send(input).expect(404);
});

it("keeps a valid review when the personal suggestion is withdrawn", async () => {
  const { api, input, choice, open } = await inbox();
  await api.post("/api/assistant/cancel").set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
    .send({ version: 1, sessionId: input.sessionId, occurrence: "appointment1", expectedRevision: 1 }).expect(200);
  const latest = await api.get("/api/assistant").expect(200);
  expect(latest.body.proposal.state).toBe("withdrawn");
  expect(latest.body.engineering).toEqual(choice);
  await open().expect(200, { taskId: task.id });
});

it("requires a fresh click after the mapping expires, even if the task is unchanged", async () => {
  const { api, choice, open } = await inbox();
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
  try {
    await open().expect(409);
    const latest = await api.get("/api/assistant").expect(200);
    expect(latest.body.engineering.mapping).not.toBe(choice.mapping);
    await open({ choice: latest.body.engineering }).expect(200, { taskId: task.id });
  } finally {
    clock.mockRestore();
  }
});

it("does not offer other workflows or an invalid enrollment as a feature review", async () => {
  await seed({ ...task, workflowRun: { ...task.workflowRun, workflowId: "bugfix" } });
  expect((await inbox()).choice).toBeUndefined();
  await seed(task);
  await enroll({ ...grant, taskId: "*" });
  expect((await inbox()).choice).toBeUndefined();
  await enroll({ ...grant, privateNote: "private" });
  expect((await inbox()).choice).toBeUndefined();
});

it("never initializes a private session for a forged or orphaned navigation", async () => {
  const api = client();
  const forged = await api.post(endpoint).set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
    .send({ version: 1, sessionId: randomUUID(), approval: true });
  await expect(readFile(state("sam-feedback"))).rejects.toMatchObject({ code: "ENOENT" });
  expect(forged.status).toBe(401);
  const { open } = await inbox();
  await rm(state("sam-feedback"));
  await open().expect(401);
  await expect(readFile(state("sam-feedback"))).rejects.toMatchObject({ code: "ENOENT" });
});
