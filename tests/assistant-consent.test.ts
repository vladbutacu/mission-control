import { once } from "node:events";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { policyDigest } from "../src/assistant/inbox-policy.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import * as fs from "../src/core/infra/fs.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { confirmedReview } from "../src/server/routes/assistant-watch.ts";
import { runWatch, watchHistory } from "../src/assistant/automation-run.ts";
import { createServer } from "../src/server/app.ts";
import { simulatedStart } from "../src/shared/assistant-simulation.ts";

let root: string;
const owner = randomUUID();
const source = { enrollment: randomUUID(), resource: randomUUID(), generation: 1,
  projectId: randomUUID(), taskId: randomUUID(), expiresAt: Date.now() + 600_000 };
const grant = { version: 1, id: randomUUID(), owner, project: source.enrollment, target: source.resource,
  generation: 1, projectId: source.projectId, taskId: source.taskId, workflowDigest: "", policyDigest,
  source: "engineering.review-status", filter: "awaiting_review", action: "private.inbox",
  days: "weekdays", maxActive: 1, expiresAt: simulatedStart + 30 * 86_400_000 };
const task = { id: source.taskId, projectId: source.projectId, title: "Private", updatedAt: "2026-01-03T00:00:00.000Z",
  reviewState: "none", turnCount: 1, messages: [],
  workflowRun: { workflowId: "code-feature", currentStepId: "review", completedSteps: [], stepApprovals: [] } };
const path = (name: string) => join(root, "data/state", name + ".json");
const save = (name: string, value: unknown) => writeFile(path(name), JSON.stringify(value));
const history = () => readFile(path("sam-automation"), "utf8");
const watch = { kind: "watch", days: "weekdays", time: "09:30" };
const endpoint = "/api/assistant/automation";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-consent-"));
  await ensureHarnessRepository(root);
  grant.workflowDigest = createHash("sha256").update(JSON.stringify(await loadWorkflow(root, "code-feature"))).digest("hex");
  await save("tasks", [task]);
  await save("sam-engineering", source);
  await save("sam-feedback", { sessionId: owner, receipt: null, anchor: Date.now() });
  await save("sam-automation-grant", grant);
  for (const flag of ["SIMULATION", "FEEDBACK", "ENGINEERING", "ACTIVATION"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(root, { recursive: true, force: true });
});

async function chat(planner = vi.fn().mockResolvedValue(watch)) {
  const app = createServer({ root, testMode: true, automationPlanner: planner });
  const api = request(app);
  const { body } = await api.get("/api/assistant").expect(200);
  const input = { version: 1, sessionId: owner, choice: body.engineering };
  const post = (url: string, data: object) => api.post(url).set("Host", "localhost:4827")
    .set("Origin", "http://localhost:4827").send({ ...input, ...data });
  const plan = async () => (await post(endpoint, { message: "Watch my linked reviews" }).expect(200)).body;
  const decide = (preview: unknown, operation = "confirm") => post(endpoint + "/consent", { preview, operation });
  return { plan, decide, post, planner, body, app, input };
}

it("binds consent to the displayed target, workflow and channel and excludes model approval", async () => {
  const { plan, decide, planner } = await chat();
  const preview = await plan();
  expect(preview.consent).toMatchObject({ kind: "confirm", grant: { authority: grant.id, revision: 1 } });
  for (const patch of [{ scope: { ...preview.draft.scope, target: randomUUID() } },
    { scope: { ...preview.draft.scope, workflowDigest: "a".repeat(64) } }, { action: "public.email" }]) {
    await decide({ ...preview, draft: { ...preview.draft, ...patch } }).expect(409);
  }
  planner.mockResolvedValueOnce({ ...watch, operation: "confirm", preview });
  expect((await plan()).kind).toBe("unsupported");
  await decide(preview).expect(409);
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it("records only confirmed revisions, preserves the active rule on refusal and permits revocation", async () => {
  const { plan, decide, planner, post } = await chat();
  const first = await plan();
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
  const result = await decide(first).expect(200);
  expect(result.body).toEqual({ state: "active", grant: first.consent.grant, confirmationId: first.consent.confirmationId });
  await decide(first).expect(409);
  const original = await history();
  planner.mockResolvedValue({ ...watch, time: "08:30" });
  const change = await plan();
  expect(change.consent.grant.revision).toBe(2);
  await decide(change, "refuse").expect(200);
  await decide(change).expect(409);
  expect(await history()).toBe(original);
  const revised = await decide(await plan()).expect(200);
  expect(revised.body.grant.revision).toBe(2);
  const revoke = (value: unknown) => post(endpoint + "/consent", { operation: "revoke", grant: value });
  await revoke(result.body.grant).expect(409);
  await revoke(revised.body.grant).expect(200);
  await revoke(revised.body.grant).expect(409);
  const entries = JSON.parse(await history()).history;
  expect(entries.map((r: { state: string }) => r.state)).toEqual(["active", "active", "revoked"]);
  expect(entries[1].draft.trigger.time).toBe("08:30");
  expect(entries[0].nextRun).toBe(Date.parse("2026-12-17T09:30:00+01:00"));
  expect(await readFile(path("tasks"), "utf8")).toEqual(JSON.stringify([task]));
});

it("requires separate approval for missing, expired, broader or unrelated permission", async () => {
  const { plan, decide, planner } = await chat();
  planner.mockResolvedValueOnce({ ...watch, days: "daily" });
  expect((await plan()).consent.kind).toBe("approval_required");
  for (const patch of [{ owner: randomUUID() }, { target: randomUUID() }, { taskId: randomUUID() },
    { workflowDigest: "a".repeat(64) }, { policyDigest: "a".repeat(64) }, { maxActive: 0 },
    { action: "send" }, { expiresAt: simulatedStart - 1 }, { generation: 2 }, { allowCode: true }]) {
    await save("sam-automation-grant", { ...grant, ...patch });
    const preview = await plan();
    expect(preview.consent.kind).toBe("approval_required");
    await decide(preview).expect(409);
  }
  await rm(path("sam-automation-grant"));
  expect((await plan()).consent.kind).toBe("approval_required");
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it("rechecks the current permission and engineering source and denies cross-session and cross-origin consent", async () => {
  const { plan, decide, post } = await chat();
  const preview = await plan();
  const consent = { operation: "confirm", preview };
  await post(endpoint + "/consent", consent).set("Origin", "https://example.com").expect(403);
  await post(endpoint + "/consent", { ...consent, sessionId: randomUUID() }).expect(401);
  await post(endpoint + "/consent", { ...consent, model: true }).expect(422);
  await save("sam-automation-grant", { ...grant, id: randomUUID() });
  await decide(preview).expect(409);
  const next = await plan();
  await save("sam-engineering", { ...source, resource: randomUUID() });
  await decide(next).expect(409);
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it("serializes consent across hosts and rejects stale or damaged history", async () => {
  const a = await chat();
  const b = await chat();
  const first = await a.plan();
  const second = await b.plan();
  const results = await Promise.all([a.decide(first), b.decide(second)]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(JSON.parse(await history()).history).toHaveLength(1);
  const fresh = await a.plan();
  await save("sam-automation", { history: [] });
  await a.decide(fresh).expect(503);
  expect(await history()).toBe('{"history":[]}');
});

it("restores the owner receipt across restart and withdraws it after revocation", async () => {
  const a = await chat();
  const receipt = (await a.decide(await a.plan()).expect(200)).body;
  const b = await chat();
  expect(b.body.reminder).toEqual(receipt.grant);
  await b.post(endpoint + "/consent", { operation: "revoke", grant: receipt.grant }).expect(200);
  expect((await chat()).body.reminder).toBeUndefined();
});

it("lets only the owner revoke after the linked review disappears", async () => {
  const a = await chat();
  const receipt = (await a.decide(await a.plan()).expect(200)).body;
  await save("tasks", []);
  const b = await chat();
  expect(b.body.engineering).toBeUndefined();
  expect(b.body.reminder).toEqual(receipt.grant);
  const revoke = { operation: "revoke", grant: receipt.grant };
  await b.post(endpoint + "/consent", { ...revoke, sessionId: randomUUID() }).expect(401);
  await b.post(endpoint + "/consent", revoke).expect(200);
  expect((await chat()).body.reminder).toBeUndefined();
});

it("denies workflow changes even when the displayed draft and standing permission are unchanged", async () => {
  const { plan, decide } = await chat();
  const preview = await plan();
  const workflow = join(root, "workflows/code-feature.yml");
  await writeFile(workflow, (await readFile(workflow, "utf8")).replace("name: Code Feature", "name: Changed"));
  await decide(preview).expect(409);
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it("denies a first occurrence outside the permission window and a grant withdrawn before confirmation", async () => {
  const { plan, decide } = await chat();
  await save("sam-automation-grant", { ...grant, expiresAt: simulatedStart + 60_000 });
  expect((await plan()).consent.kind).toBe("approval_required");
  await save("sam-automation-grant", grant);
  const preview = await plan();
  await rm(path("sam-automation-grant"));
  await decide(preview).expect(409);
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it("keeps the existing preview-only simulator when activation is disabled", async () => {
  vi.stubEnv("HARNESS_SAM_ACTIVATION", "0");
  const { plan, decide } = await chat();
  const preview = await plan();
  expect(preview.consent).toBeUndefined();
  await decide(preview).expect(404);
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["before planning", "after planning", "revision changed", "authority withdrawn"])(
  "recovers a busy task snapshot only if still authorized (%s)", async phase => {
    const { post, planner } = await chat();
    const file = "data/state/tasks.json";
    const lock = vi.spyOn(fs, "withFileLock");
    const start = () => post(endpoint, { message: "Watch my linked reviews" }).then(response => response);
    const before = phase === "before planning";
    let release!: () => void;
    const planned = new Promise<void>(resolve => { release = resolve; });
    if (!before) planner.mockImplementationOnce(async () => { await planned; return watch; });
    let pending: ReturnType<typeof start> | undefined;
    try {
      if (!before) {
        pending = start();
        await vi.waitFor(() => expect(planner).toHaveBeenCalledOnce());
      }
      await fs.withFileLock(root, file, async () => {
        lock.mockClear();
        pending ??= start();
        release();
        await vi.waitFor(() => expect(lock.mock.calls.some(([, name]) => name === file)).toBe(true), { interval: 2 });
        const attempt = lock.mock.calls.findIndex(([, name]) => name === file);
        await expect(lock.mock.results[attempt]?.value).rejects.toThrow("Timed out acquiring lock");
        if (phase === "revision changed") await save("tasks", [{ ...task, updatedAt: "2026-01-04T00:00:00.000Z" }]);
        if (phase === "authority withdrawn") await rm(path("sam-engineering"));
      });
      const result = await pending!;
      if (before || phase === "after planning") {
        expect(result.status).toBe(200);
        expect(result.body.consent.kind).toBe("confirm");
      } else {
        expect(result.status).toBe(409);
        expect(result.body).toEqual({ error: "stale_review" });
      }
      expect(planner).toHaveBeenCalledTimes(1);
      await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      release();
      lock.mockRestore();
    }
  });

it("reports sustained contention as unavailable and retains the unchanged mapping for a fresh read", async () => {
  const { post, plan, planner } = await chat();
  await fs.withFileLock(root, "data/state/tasks.json", async () => {
    await post(endpoint, { message: "Watch my linked reviews" }).expect(503, { error: "preview_unavailable" });
  });
  expect(planner).not.toHaveBeenCalled();
  expect((await plan()).consent.kind).toBe("confirm");
  await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
});

it("retains the first confirmation when an edit disconnects during review backoff", async () => {
  const { app, plan, input, planner, decide } = await chat();
  const preview = await plan();
  const server = app.listen(0, "127.0.0.1");
  const lock = vi.spyOn(fs, "withFileLock");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error("Missing port");
    const origin = "http://127.0.0.1:" + address.port;
    const file = "data/state/tasks.json";
    await fs.withFileLock(root, file, async () => {
      lock.mockClear();
      const closed = new Promise<void>(resolve => server.once("request", (_req, res) => res.once("close", resolve)));
      const controller = new AbortController();
      const edit = fetch(origin + endpoint, { method: "POST", headers: { origin, "content-type": "application/json" },
        signal: controller.signal, body: JSON.stringify({ ...input, message: "Earlier", continuation: preview.continuation }) });
      await vi.waitFor(() => expect(lock.mock.calls.some(([, name]) => name === file)).toBe(true), { interval: 2 });
      controller.abort();
      await expect(edit).rejects.toMatchObject({ name: "AbortError" });
      await closed;
    });
    const response = await decide(preview);
    expect([response.status, planner.mock.calls.length]).toEqual([200, 1]);
  } finally {
    lock.mockRestore();
    server.close();
  }
});

it("rechecks the next run after waiting for a busy review at confirmation", async () => {
  const { plan, decide } = await chat(vi.fn().mockResolvedValue({ ...watch, time: "09:06" }));
  const preview = await plan();
  const file = "data/state/tasks.json";
  const lock = vi.spyOn(fs, "withFileLock");
  const clock = vi.spyOn(Date, "now");
  try {
    let pending!: Promise<number>;
    await fs.withFileLock(root, file, async () => {
      lock.mockClear();
      pending = decide(preview).then(result => result.status);
      await vi.waitFor(() => expect(lock.mock.calls.some(([, name]) => name === file)).toBe(true), { interval: 2 });
      clock.mockReturnValue(Date.now() + 61_000);
    });
    expect(await pending).toBe(409);
    await expect(history()).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    clock.mockRestore();
    lock.mockRestore();
  }
});

it("rechecks the enrolled permission instead of dispatching from an old receipt", async () => {
  const { plan, decide } = await chat();
  const receipt = (await decide(await plan()).expect(200)).body;
  const clock = () => Date.parse("2026-12-17T09:30:00+01:00");
  const port = confirmedReview(root, owner, clock);
  const current = () => port.current(async entry => entry.authority);
  expect(await current()).toBe(receipt.grant.authority);
  await save("sam-automation-grant", { ...grant, id: randomUUID() });
  expect(await current()).toBeUndefined();
});

it("reads only the confirmed review and rechecks the owner, generation, expiry and workflow", async () => {
  const { plan, decide } = await chat();
  const clock = () => Date.parse("2026-12-17T09:30:00+01:00");
  const port = confirmedReview(root, owner, clock);
  const current = () => port.current(async entry => entry);
  const preview = await plan();
  expect(await current()).toBeUndefined();
  await decide(preview).expect(200);
  const entry = (await current())!;
  expect(entry.trigger).toEqual({ kind: "local", ...preview.draft.trigger });
  expect(entry.nextRun).toBe(clock());
  expect(await port.observe(entry)).toEqual({ revision: Date.parse(task.updatedAt), waiting: true });
  expect(await port.observe({ ...entry, target: randomUUID() })).toBeUndefined();
  expect(await confirmedReview(root, owner, () => grant.expiresAt).current(async value => value)).toBeUndefined();
  expect(await confirmedReview(root, randomUUID(), clock).current(async value => value)).toBeUndefined();
  await save("sam-engineering", { ...source, generation: 2 });
  expect(await current()).toBeUndefined();
  expect(await port.observe(entry)).toBeUndefined();
  await save("sam-engineering", source);
  await save("tasks", [{ ...task, workflowRun: { ...task.workflowRun, workflowId: "bugfix" } }]);
  expect(await port.observe(entry)).toBeUndefined();
  await save("tasks", [{ ...task, updatedAt: "2025-01-03T00:00:00.000Z" }]);
  expect(await port.observe(entry)).toBeUndefined();
  await save("sam-feedback", { sessionId: randomUUID(), receipt: null, anchor: Date.now() });
  expect(await current()).toBeUndefined();
  expect(await port.observe(entry)).toBeUndefined();
});

it("denies a watch read after revocation while the task snapshot is busy", async () => {
  const { plan, decide, post } = await chat();
  const receipt = (await decide(await plan()).expect(200)).body;
  const port = confirmedReview(root, owner, () => Date.parse("2026-12-17T09:30:00+01:00"));
  const watch = (await port.current(async entry => entry))!;
  const file = "data/state/tasks.json";
  const lock = vi.spyOn(fs, "withFileLock");
  try {
    let pending!: ReturnType<typeof port.observe>;
    await fs.withFileLock(root, file, async () => {
      lock.mockClear();
      pending = port.observe(watch);
      await vi.waitFor(() => expect(lock.mock.calls.some(([, name]) => name === file)).toBe(true), { interval: 2 });
      await post(endpoint + "/consent", { operation: "revoke", grant: receipt.grant }).expect(200);
    });
    expect(await pending).toBeUndefined();
    expect(await port.current(async entry => entry)).toBeUndefined();
  } finally {
    lock.mockRestore();
  }
});

it("drives the confirmed review with Chat closed and withdraws a resolved notice on the next morning", async () => {
  const { plan, decide } = await chat();
  const preview = await plan();
  const morning = Date.parse("2026-12-17T09:30:00+01:00");
  let now = morning - 1;
  const clock = () => now;
  const store = { path: join(root, "private.sqlite"), key: randomBytes(32), create: true };
  const host = () => confirmedReview(root, owner, clock);
  const tick = () => runWatch(store, host(), { kind: "clock" }, clock);
  expect(await tick()).toBe("skipped");
  await decide(preview).expect(200);
  expect(await tick()).toBe("skipped");
  const revision = Date.parse(task.updatedAt);
  expect(await runWatch(store, host(), { kind: "change", revision }, clock)).toBe("skipped");
  now++;
  expect((await Promise.all([tick(), tick()])).sort()).toEqual(["committed", "skipped"]);
  store.create = false;
  expect(await tick()).toBe("skipped");
  const nextRun = morning + 86_400_000;
  const first = await watchHistory(store, host(), clock);
  expect(first).toMatchObject({ nextRun, notices: [{ target: source.resource, revision }],
    receipts: [{ outcome: "waiting", epoch: 1 }] });
  expect(JSON.stringify(first)).not.toContain(task.title);
  expect(JSON.stringify(first)).not.toContain(task.id);
  await save("tasks", [{ ...task, updatedAt: "2026-01-03T00:00:01.000Z",
    upstream: { closedAt: "2026-01-03T00:00:01.000Z" } }]);
  now = nextRun;
  expect(await tick()).toBe("committed");
  expect(await watchHistory(store, host(), clock)).toMatchObject({
    nextRun: Date.parse("2026-12-21T09:30:00+01:00"), notices: [],
    receipts: [{ outcome: "waiting" }, { outcome: "clear", revision: revision + 1000 }],
  });
});

it("processes only a separately confirmed change registration and clears a resolved review immediately", async () => {
  const revision = Date.parse(task.updatedAt);
  const event = { version: 1, id: randomUUID(), authority: randomUUID(), owner, revision: 1, confirmedAt: simulatedStart,
    confirmationId: randomUUID(), expiresAt: grant.expiresAt, project: source.enrollment, target: source.resource,
    projectId: source.projectId, taskId: source.taskId, generation: source.generation, workflowDigest: grant.workflowDigest,
    policyDigest, source: "engineering.review-status", trigger: "change", filter: "awaiting_review", action: "private.inbox",
    fromRevision: revision, maxActive: 1 };
  const store = { path: join(root, "events.sqlite"), key: randomBytes(32), create: true };
  const clock = () => simulatedStart + 1_000;
  const host = () => confirmedReview(root, owner, clock);
  const change = (revision: number) => runWatch(store, host(), { kind: "change", revision }, clock);
  expect(await change(revision)).toBe("skipped");
  await save("sam-automation-event", event);
  expect(await change(revision)).toBe("skipped");
  await rm(path("sam-automation-grant"));
  expect(await runWatch(store, host(), { kind: "clock" }, clock)).toBe("skipped");
  expect(await change(revision + 1)).toBe("skipped");
  expect(await change(revision)).toBe("committed");
  expect(await change(revision)).toBe("skipped");
  expect(await watchHistory(store, host(), clock)).toMatchObject({ notices: [{ revision, target: source.resource }] });
  await save("tasks", [{ ...task, updatedAt: new Date(revision + 1000).toISOString(),
    upstream: { closedAt: new Date(revision + 1000).toISOString() } }]);
  expect(await change(revision + 1000)).toBe("committed");
  expect(await watchHistory(store, host(), clock)).toMatchObject({
    nextRun: null, notices: [], receipts: [{ outcome: "waiting" }, { outcome: "clear" }],
  });
  for (const patch of [{ confirmationId: null }, { trigger: "daily" }, { action: "email" },
    { owner: randomUUID() }, { projectId: randomUUID() }, { scope: "*" }, { generation: 2 },
    { expiresAt: clock() }, { confirmedAt: clock() + 1 }, { taskId: randomUUID() }]) {
    await save("sam-automation-event", { ...event, ...patch });
    expect(await watchHistory(store, host(), clock)).toBeUndefined();
  }
  await rm(path("sam-automation-event"));
  expect(await watchHistory(store, host(), clock)).toBeUndefined();
});

it("continues observing after the same review enrollment is renewed", async () => {
  const { plan, decide } = await chat();
  await decide(await plan()).expect(200);
  const port = confirmedReview(root, owner, () => simulatedStart + 10_000);
  const entry = (await port.current(async entry => entry))!;
  const waiting = { revision: Date.parse(task.updatedAt), waiting: true };
  expect(await port.observe(entry)).toEqual(waiting);
  await save("sam-engineering", { ...source, expiresAt: source.expiresAt + 600_000 });
  expect(await port.observe(entry)).toEqual(waiting);
});
