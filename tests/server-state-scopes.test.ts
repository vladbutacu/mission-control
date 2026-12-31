import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { vi } from "vitest";
import { onStateChange } from "../src/core/infra/state-bus.ts";
import { changeHarnessSettings } from "../src/core/settings.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { stateDomains } from "../src/shared/state-scopes.ts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

const endpoint = "/api/state/scopes";
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "state-scopes-"));
  await ensureHarnessRepository(root);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

it("returns tasks, activity thresholds and session indicators without run history", async () => {
  const activityThresholds = { staleMs: 120000, longRunMs: 1800000 };
  await changeHarnessSettings(root, current => ({ ...current, activityThresholds }));
  const app = createServer({ root, testMode: true });
  const { body } = await request(app).get(endpoint).query({ scope: "tasks" }).expect(200);
  expect(body).toEqual({
    snapshot: expect.any(String), part: 0, next: null,
    data: { tasks: [], activityThresholds, inflightTaskIds: [], interactiveSessions: [] }
  });
});

it("shares one run read across autonomy and runs and pins history across pages", async () => {
  const app = createServer({ root, testMode: true });
  const seed = (taskId: string) => createRun(root, {
    taskId, taskTitle: taskId, status: "running", agent: "grok",
    startedAt: "2026-01-01T00:00:00Z", artifacts: []
  });
  const oldest = await seed("one");
  const latest = await seed("autonomy:merge-status-sweep");
  const reads = vi.spyOn(fs, "readFile");
  syncBuiltinESMExports();
  const buckets = () => reads.mock.calls.filter(([file]) => path.basename(String(file)) === "runs.json");
  try {
    await request(app).get(endpoint).query({ scope: "tasks" }).expect(200);
    expect(buckets()).toHaveLength(0);
    const { body: first } = await request(app).get(endpoint + "?scope=runs&scope=autonomy&limit=1").expect(200);
    expect(buckets()).toHaveLength(1);
    expect(first.data.runs).toEqual([latest]);
    await seed("later");
    reads.mockClear();
    const jobs = [...first.data.autonomyJobs];
    let cursor = first.next;
    let part = 1;
    while (cursor && part < 100) {
      const { body } = await request(app).get(endpoint).query({ cursor }).expect(200);
      expect(body).toMatchObject({ snapshot: first.snapshot, part });
      if (part === 1) expect(body.data.runs).toEqual([oldest]);
      else expect(body.data).not.toHaveProperty("runs");
      expect(body.data.autonomyJobs?.length ?? 0).toBeLessThanOrEqual(1);
      jobs.push(...(body.data.autonomyJobs ?? []));
      cursor = body.next;
      part++;
    }
    expect(cursor).toBeNull();
    expect(part).toBeGreaterThan(1);
    expect(jobs).toContainEqual(expect.objectContaining({ id: "merge-status-sweep", activeRunId: latest.id }));
    expect(buckets()).toHaveLength(0);
    await request(app).get(endpoint).query({ cursor: first.next }).expect(409);
  } finally {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
  }
});

it("reconstructs the public fields of a full refresh without the installation path", async () => {
  const app = createServer({ root, testMode: true });
  const { body: full } = await request(app).get("/api/state").expect(200);
  const { body } = await request(app).get(endpoint).query({ scope: stateDomains, limit: 200 }).expect(200);
  expect(body.next).toBeNull();
  expect(body.data).not.toHaveProperty("root");
  expect({ ...body.data, root }).toEqual(full);
});

it("rejects malformed, mixed and unsupported scope requests", async () => {
  const app = createServer({ root, testMode: true });
  for (const query of ["", "scope=all", "scope=task:one", "scope=tasks&scope=other", "scope=tasks&limit=0",
    "scope=tasks&limit=201", "scope=tasks&limit=1.5", "scope=tasks&cursor=x", "cursor=", "scope=tasks&extra=1"]) {
    await request(app).get(endpoint + "?" + query).expect(422);
  }
  await request(app).get(endpoint + "?cursor=expired").expect(409);
});

it("evicts abandoned snapshots without losing the latest continuation", async () => {
  const app = createServer({ root, testMode: true });
  const cursors: string[] = [];
  for (let index = 0; index < 9; index++) {
    const { body } = await request(app).get(endpoint + "?scope=autonomy&limit=1").expect(200);
    expect(body.next).toEqual(expect.any(String));
    cursors.push(body.next);
  }
  await request(app).get(endpoint).query({ cursor: cursors[0] }).expect(409);
  await request(app).get(endpoint).query({ cursor: cursors.at(-1) }).expect(200);
});

it("opens the dashboard shell without private content and limits viewer discovery to the paired host", async () => {
  const samViewer = "http://[::1]:41000";
  const app = createServer({ root, testMode: true, samViewer });
  const shell = "/api/state/shell";
  const seed = path.join(root, "data", "runs", ".gitkeep");
  await fs.unlink(seed);
  const { body } = await request(app).get(shell).set("Host", "127.0.0.1")
    .expect(200).expect("Cache-Control", "no-store").expect("X-Sam-Viewer-Origin", samViewer);
  expect(body).toEqual({ theme: "dark", projects: [] });
  await expect(fs.stat(seed)).rejects.toMatchObject({ code: "ENOENT" });
  const unpaired = await request(app).get(shell).set("Host", "localhost").expect(200);
  expect(unpaired.headers).not.toHaveProperty("x-sam-viewer-origin");
});

it("notifies open dashboards only after a new theme is saved", async () => {
  const app = createServer({ root, testMode: true });
  const changed = vi.fn();
  const detach = onStateChange(changed);
  try {
    await request(app).patch("/api/settings").send({ theme: "bad" }).expect(400);
    expect(changed).not.toHaveBeenCalled();
    await request(app).patch("/api/settings").send({ theme: "light" }).expect(200);
    expect(changed).toHaveBeenCalledWith(["settings"]);
    const shell = await request(app).get("/api/state/shell").expect(200);
    expect(shell.body.theme).toBe("light");
  } finally {
    detach();
  }
});

it("reads fresh dashboard settings without repeating asset migration", async () => {
  const app = createServer({ root, testMode: true });
  const settings = endpoint + "?scope=settings";
  const manifest = path.join(root, "data", "state", "runtime-assets-manifest.json");
  const reads = vi.spyOn(fs, "readFile");
  syncBuiltinESMExports();
  try {
    for (const [url, theme] of [[settings, "dark"], ["/api/state", "light"]] as const) {
      if (theme === "light") await request(app).patch("/api/settings").send({ theme }).expect(200);
      reads.mockClear();
      const { body } = await request(app).get(url).expect(200);
      expect((body.data ?? body).settings.theme).toBe(theme);
      expect(reads.mock.calls.filter(([file]) => file === manifest)).toHaveLength(0);
    }
  } finally {
    reads.mockRestore();
    syncBuiltinESMExports();
  }
});

it("reads dashboard preferences without running repository setup or loading agent state", async () => {
  const app = createServer({ root, testMode: true });
  const seed = path.join(root, "data", "runs", ".gitkeep");
  await fs.unlink(seed);
  const { body } = await request(app).get("/api/state/preferences").expect(200).expect("Cache-Control", "no-store");
  expect(Object.keys(body).sort()).toEqual(["root", "settings"]);
  expect(body.root).toBe(root);
  expect(body.settings.theme).toBe("dark");
  await expect(fs.stat(seed)).rejects.toMatchObject({ code: "ENOENT" });
});
