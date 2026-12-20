import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { automationReply } from "../src/assistant/automation.ts";
import { simulatedStart, simulatedZone } from "../src/shared/assistant-simulation.ts";

const watch = { kind: "watch", days: "weekdays", time: "09:30" };
const scope = { project: randomUUID(), target: randomUUID(), revision: 1, generation: 1, workflowDigest: "a".repeat(64) };

it("keeps ambiguous ownership, missing timezone, embedded commands and unknown connectors inactive", () => {
  const reply = (value: unknown, zone = simulatedZone) => automationReply(value, scope, simulatedStart, zone);
  expect(reply({ kind: "clarify", field: "owner" })).toMatchObject({ kind: "clarify", question: expect.any(String) });
  expect(reply(watch, "")).toMatchObject({ kind: "clarify", question: expect.any(String) });
  for (const invalid of [{ ...watch, command: "touch unwanted" }, { ...watch, connector: "missing" },
    { kind: "unsupported", reason: "command" }, { kind: "unsupported", reason: "connector" },
    { ...watch, time: "24:00" }, { ...watch, owner: "everyone" }, { ...watch, active: true }, null]) {
    expect(reply(invalid)).toEqual({ kind: "unsupported", reason: expect.any(String) });
  }
});

it("projects the next three local runs across a weekend and a clock change", () => {
  const reply = automationReply(watch, scope, Date.parse("2026-03-26T09:30:00+01:00"), simulatedZone);
  expect(reply).toMatchObject({ kind: "preview", draft: { enabled: false, scope, preview: {
    runs: ["Fri 27 Mar, 09:30", "Mon 30 Mar, 09:30", "Tue 31 Mar, 09:30"],
  } } });
});

describe("disposable Chat planner", () => {
  let root: string;
  const grant = { enrollment: scope.project, resource: scope.target, generation: 1,
    projectId: randomUUID(), taskId: randomUUID(), expiresAt: Date.now() + 600_000 };
  const task = { id: grant.taskId, projectId: grant.projectId, title: "PRIVATE_CANARY",
    updatedAt: "2026-01-03T00:00:00.000Z", reviewState: "none", turnCount: 1, messages: [],
    workflowRun: { workflowId: "code-feature", currentStepId: "review", completedSteps: [], stepApprovals: [] } };
  const state = (file: string) => join(root, "data/state", file + ".json");
  const enroll = (data = grant) => writeFile(state("sam-engineering"), JSON.stringify(data));
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "sam-watch-"));
    await ensureHarnessRepository(root);
    await writeFile(state("tasks"), JSON.stringify([task]));
    await enroll();
    for (const flag of ["SIMULATION", "FEEDBACK", "ENGINEERING"]) vi.stubEnv("HARNESS_SAM_" + flag, "1");
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(root, { recursive: true, force: true });
  });

  async function chat(automationPlanner: import("../src/assistant/automation.ts").AutomationPlanner) {
    const api = request(createServer({ root, testMode: true, automationPlanner }));
    const { body } = await api.get("/api/assistant").expect(200);
    expect(body.automation).toBe(true);
    const input = { version: 1, sessionId: body.feedback.sessionId, choice: body.engineering,
      message: "Watch my open PRs on weekdays and tell me when I am needed" };
    const send = (patch = {}, origin = "http://localhost:4827") => api.post("/api/assistant/automation")
      .set("Host", "localhost:4827").set("Origin", origin).send({ ...input, ...patch });
    return { input, send };
  }

  it("previews and edits a linked review without creating a job, exposing private identifiers or changing files", async () => {
    const planner = vi.fn().mockResolvedValueOnce(watch).mockResolvedValueOnce({ ...watch, time: "08:30" });
    const { send, input } = await chat(planner);
    const settledFiles = async () => {
      await vi.waitFor(async () => expect(await readdir(join(root, "data/state/.backup-writers"))).toEqual([]));
      return readdir(root, { recursive: true });
    };
    const before = await settledFiles();
    const initial = await send().expect(200);
    expect(initial.body).toMatchObject({ kind: "preview", draft: { version: 1, enabled: false,
      scope: { project: grant.enrollment, target: grant.resource, revision: input.choice.revision },
      filter: "awaiting_review", action: "private.inbox", preview: { runs: expect.any(Array) } } });
    expect(initial.body.draft.preview.runs).toHaveLength(3);
    const edit = { message: "Make it 08:30 instead", continuation: initial.body.continuation };
    const updated = await send(edit).expect(200);
    expect(updated.body.draft.preview.runs[0]).toContain("18 Dec");
    expect(updated.body.draft.trigger.time).toBe("08:30");
    expect(planner.mock.calls[1]?.[0].previous).toEqual(watch);
    await send(edit).expect(409);
    expect(planner).toHaveBeenCalledTimes(2);
    for (const secret of [grant.projectId, grant.taskId, "PRIVATE_CANARY", input.choice.mapping]) {
      expect(JSON.stringify([planner.mock.calls, initial.body, updated.body])).not.toContain(secret);
    }
    expect(await settledFiles()).toEqual(before);
    expect(await readFile(state("tasks"), "utf8")).toEqual(JSON.stringify([task]));
  });

  it("retains the original request through both questions and bounds repeated clarification", async () => {
    const planner = vi.fn().mockResolvedValueOnce({ kind: "clarify", field: "owner" })
      .mockResolvedValue({ kind: "clarify", field: "time" });
    const { send } = await chat(planner);
    const message = "Watch open PRs every day at 8";
    const owner = await send({ message }).expect(200);
    const time = await send({ message: "Mine", continuation: owner.body.continuation }).expect(200);
    const again = await send({ message: "8 pm", continuation: time.body.continuation }).expect(200);
    expect(planner.mock.calls[2]?.[0].previous).toMatchObject({ request: "Mine", previous: { request: message } });
    expect(again.body).toEqual({ kind: "unsupported", reason: expect.any(String) });
    await send({ continuation: time.body.continuation }).expect(409);
  });

  it("rejects forged scope and rechecks authorization after planning", async () => {
    const planner = vi.fn(async () => {
      await enroll({ ...grant, resource: randomUUID() });
      return watch;
    });
    const { input, send } = await chat(planner);
    await send({}, "https://example.com").expect(403);
    await send({ active: true }).expect(422);
    await send({ sessionId: randomUUID() }).expect(401);
    await send({ choice: { ...input.choice, mapping: "0".repeat(64) } }).expect(409);
    await send().expect(409);
    expect(planner).toHaveBeenCalledTimes(1);
  });
});

it("moves a skipped local run to the first valid minute and never repeats the autumn hour", () => {
  function first(utc: string) {
    const reply = automationReply({ ...watch, days: "daily", time: "02:30" }, scope, Date.parse(utc), simulatedZone);
    return reply.kind === "preview" && reply.draft.preview.runs[0];
  }
  expect(first("2026-03-28T15:00:00Z")).toBe("Sun 29 Mar, 03:00");
  expect(first("2026-10-25T00:45:00Z")).toBe("Mon 26 Oct, 02:30");
});
