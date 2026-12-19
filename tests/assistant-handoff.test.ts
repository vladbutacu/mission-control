import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import * as runners from "../src/runners/index.ts";
import * as memory from "../src/memory/auto-capture.ts";
import { createServer } from "../src/server/app.ts";

const endpoint = "/api/assistant/handoff";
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
const state = (file: string) => join(root, "data/state", file);
const put = (file: string, value: unknown) => writeFile(state(file + ".json"), JSON.stringify(value));
const permit = { projectId: grant.projectId, taskId: grant.taskId, id: randomUUID(), verb: "review_feature", project: grant.enrollment, target: grant.resource,
  generation: 1, workflowDigest: "", expiresAt: grant.expiresAt };

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-handoff-"));
  await ensureHarnessRepository(root);
  const workflow = await loadWorkflow(root, "code-feature");
  permit.workflowDigest = createHash("sha256").update(JSON.stringify(workflow)).digest("hex");
  await put("tasks", [task]);
  await put("sam-engineering", grant);
  await put("sam-handoff", permit);
  for (const flag of ["SIMULATION", "FEEDBACK", "ENGINEERING", "HANDOFF"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function inbox() {
  const api = request(createServer({ root, testMode: true }));
  const { body } = await api.get("/api/assistant").expect(200);
  const input = { version: 1, sessionId: body.feedback.sessionId, choice: body.engineering, verb: "review_feature" };
  const send = (operation: string, patch = {}) => api.post(endpoint).set("Host", "localhost:4827")
    .set("Origin", "http://localhost:4827").send({ ...input, operation, ...patch });
  return { api, body, input, send };
}

it("records once under simultaneous confirmation and rejects replay, unexpected targets and workflow drift", async () => {
  const { send, input } = await inbox();
  const before = await readFile(state("tasks.json"));
  const wrong = await send("preview", { choice: { ...input.choice, target: randomUUID() } });
  const preview = await send("preview");
  const confirm = () => send("confirm", { confirmationId: preview.body.confirmationId, preview: preview.body });
  const both = await Promise.all([confirm(), confirm()]);
  const replay = await confirm();
  const duplicate = await send("preview");
  const file = join(root, "workflows/code-feature.yml");
  await writeFile(file, (await readFile(file, "utf8")).replace("name: Code Feature", "name: Changed"));
  const changed = await send("preview");
  expect({ wrong: wrong.status, preview: preview.status, both: both.map(r => r.status).sort(),
    replay: replay.status, duplicate: duplicate.status, changed: changed.status })
    .toEqual({ wrong: 409, preview: 200, both: [200, 409], replay: 409, duplicate: 200, changed: 409 });
  expect(duplicate.body).toEqual(both.find(r => r.status === 200)?.body);
  expect(await readdir(state("sam-handoffs"))).toEqual([preview.body.intent + ".json"]);
  expect(await readFile(state("tasks.json"))).toEqual(before);
});

it("binds the review preview to a scoped dry run and returns the same audited receipt after restart", async () => {
  const deny = (): never => { throw Error("Unexpected engineering action"); };
  const guards = [
    vi.spyOn(runners, "createAgentRunner").mockImplementation(deny),
    vi.spyOn(runners, "createRunnerForRouting").mockImplementation(deny),
    vi.spyOn(memory, "captureProjectContextFromTask").mockImplementation(deny),
  ];
  const { body, send } = await inbox();
  expect(body.handoff).toBe(true);
  const taskBytes = await readFile(state("tasks.json"));
  const privateBytes = await readFile(state("sam-feedback.json"));
  const { body: preview } = await send("preview").expect(200);
  const expected = { verb: "review_feature", grant: permit.id, project: grant.enrollment, target: grant.resource,
    revision: Date.parse(task.updatedAt), workflowDigest: permit.workflowDigest, intent: expect.stringMatching(/^[a-f0-9]{64}$/) };
  expect(preview).toEqual({ ...expected, state: "preview", confirmationId: expect.any(String) });
  await expect(readdir(state("sam-handoffs"))).rejects.toMatchObject({ code: "ENOENT" });
  const result = await send("confirm", { confirmationId: preview.confirmationId, preview }).expect(200);
  expect(result.body).toEqual({ state: "recorded", intent: preview.intent, receiptId: expect.any(String) });
  const path = state("sam-handoffs/" + preview.intent + ".json");
  const saved = await readFile(path, "utf8");
  expect(JSON.parse(saved)).toEqual({ ...expected, intent: preview.intent, mode: "dry-run", generation: 1,
    version: 1, receiptId: result.body.receiptId, recordedAt: expect.any(Number) });
  for (const secret of [grant.projectId, grant.taskId, task.title, body.feedback.sessionId, preview.confirmationId,
    body.proposal.detail, body.engineering.mapping]) expect(saved).not.toContain(secret);
  const restarted = await inbox();
  await restarted.send("preview").expect(200, result.body);
  expect(await readFile(path, "utf8")).toEqual(saved);
  expect(await readFile(state("tasks.json"))).toEqual(taskBytes);
  expect(await readFile(state("sam-feedback.json"))).toEqual(privateBytes);
  for (const guard of guards) expect(guard).not.toHaveBeenCalled();
});

it.each(["digest", "grant", "scope", "closed", "approved", "revision", "expired", "disabled", "navigation"])(
  "blocks a confirmation after a change to %s", async change => {
    const { send, input, api } = await inbox();
    const { body: preview } = await send("preview").expect(200);
    if (change === "digest") {
      const file = join(root, "workflows/code-feature.yml");
      await writeFile(file, (await readFile(file, "utf8")).replace("name: Code Feature", "name: Changed"));
    }
    if (change === "grant") await put("sam-handoff", { ...permit, id: randomUUID() });
    if (change === "scope") await put("sam-engineering", { ...grant, projectId: randomUUID() });
    if (change === "closed") await put("tasks", [{ ...task, resolution: "completed" }]);
    if (change === "approved") await put("tasks", [{ ...task, reviewState: "approved" }]);
    if (change === "revision") await put("tasks", [{ ...task, updatedAt: "2026-01-03T00:01:00.000Z" }]);
    if (change === "expired") vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
    if (change === "disabled") vi.stubEnv("HARNESS_SAM_HANDOFF", "0");
    if (change === "navigation") await api.post("/api/assistant/open-review")
      .set("Host", "localhost:4827").set("Origin", "http://localhost:4827")
      .send({ version: 1, sessionId: input.sessionId, choice: input.choice }).expect(200);
    const before = await readFile(state("tasks.json"));
    await send("confirm", { confirmationId: preview.confirmationId, preview }).expect(409);
    expect(await readFile(state("tasks.json"))).toEqual(before);
    await expect(readdir(state("sam-handoffs"))).rejects.toMatchObject({ code: "ENOENT" });
  });

it("asks about unknown work and denies forged instructions, approval, foreign sessions and cancelled previews", async () => {
  const { send, input, api } = await inbox();
  await send("preview", { verb: "other_work" }).expect(200, { state: "clarify" });
  await send("preview", { instruction: "private" }).expect(422);
  await send("confirm", { approved: true }).expect(422);
  await send("confirm", { confirmationId: randomUUID(), preview: {} }).expect(409);
  await send("preview", { sessionId: randomUUID() }).expect(401);
  await api.post(endpoint).set("Host", "localhost:4827").set("Origin", "http://localhost:4828")
    .send({ ...input, operation: "preview" }).expect(403);
  const { body } = await send("preview").expect(200);
  const token = { confirmationId: body.confirmationId };
  await send("cancel", token).expect(200, { state: "cancelled" });
  await send("confirm", { ...token, preview: body }).expect(409);
  await expect(readdir(state("sam-handoffs"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires a separate grant for the exact reviewed workflow and leaves navigation available", async () => {
  for (const patch of [{ workflowDigest: "a".repeat(64) }, { generation: 2 }, { target: randomUUID() },
    { project: randomUUID() }, { verb: "launch" }, { expiresAt: 1 }, { extra: true }]) {
    await put("sam-handoff", { ...permit, ...patch });
    const { body, send } = await inbox();
    expect(body.engineering).toBeDefined();
    expect(body.handoff).toBeUndefined();
    await send("preview").expect(409);
  }
  vi.stubEnv("HARNESS_SAM_HANDOFF", undefined);
  const { body, send } = await inbox();
  expect(body.handoff).toBeUndefined();
  await send("preview").expect(404);
});

it("never reuses a grant after a restart retargets the same public aliases", async () => {
  const { send } = await inbox();
  await send("preview").expect(200);
  const replacement = { ...grant, projectId: randomUUID(), taskId: randomUUID() };
  await put("sam-engineering", replacement);
  await put("tasks", [{ ...task, id: replacement.taskId, projectId: replacement.projectId }]);
  const restarted = await inbox();
  expect(restarted.body.engineering).toBeDefined();
  expect(restarted.body.handoff).toBeUndefined();
  await restarted.send("preview").expect(409);
  await expect(readdir(state("sam-handoffs"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires the exact displayed preview, even with a valid confirmation ID", async () => {
  const { send } = await inbox();
  const { body } = await send("preview").expect(200);
  await send("confirm", { confirmationId: body.confirmationId }).expect(422);
  for (const patch of [{ project: randomUUID() }, { grant: randomUUID() }, { workflowDigest: "1".repeat(64) },
    { verb: "approve" }, { instruction: "PRIVATE" }, { revision: 1 }]) {
    const { body: preview } = await send("preview").expect(200);
    await send("confirm", { confirmationId: preview.confirmationId, preview: { ...preview, ...patch } }).expect(409);
  }
  await expect(readdir(state("sam-handoffs"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("deduplicates across two hosts and fails closed if the stored audit no longer matches", async () => {
  const first = await inbox();
  const second = await inbox();
  async function prepare(host: typeof first) {
    const { body: preview } = await host.send("preview").expect(200);
    return { confirmationId: preview.confirmationId, preview };
  }
  const left = await prepare(first);
  const right = await prepare(second);
  expect(left.confirmationId).not.toBe(right.confirmationId);
  expect(left.preview.intent).toBe(right.preview.intent);
  const [a, b] = await Promise.all([
    first.send("confirm", left).expect(200), second.send("confirm", right).expect(200),
  ]);
  expect(a.body).toEqual(b.body);
  expect(await readdir(state("sam-handoffs"))).toEqual([a.body.intent + ".json"]);
  const file = state("sam-handoffs/" + a.body.intent + ".json");
  const invalid = JSON.stringify({ ...JSON.parse(await readFile(file, "utf8")), project: randomUUID() });
  await writeFile(file, invalid);
  await second.send("preview").expect(503);
  expect(await readFile(file, "utf8")).toEqual(invalid);
});
