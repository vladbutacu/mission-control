import { mkdtemp, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it, beforeEach, afterEach } from "vitest";

import { createServer } from "../src/server/app.ts";
import {
  abortAllInflightTurns,
  listInflightTaskIds,
  registerInflightTurn
} from "../src/runtime/sessions.ts";
import { emitStateChange, taskScopes } from "../src/core/infra/state-bus.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import * as runEvents from "../src/core/runs/events.ts";
import { createRun } from "../src/core/tasks/runs.ts";
import { approveTask, setTaskStatus, updateTask } from "../src/core/tasks/tasks.ts";
import type { AgentRunner } from "../src/runners/types.ts";

class MockRunner implements AgentRunner {
  agent = "codex" as const;
  aborted = false;

  abort(): void {
    this.aborted = true;
  }

  runTurn(): Promise<never> {
    return new Promise(() => {});
  }
}

describe("server routes", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-server-"));
    await ensureHarnessRepository(root);
    abortAllInflightTurns();
  });

  afterEach(async () => {
    abortAllInflightTurns();
    await rm(root, { recursive: true, force: true });
  });

  it("refreshes the dashboard after an upgrade with the same HTML size and package timestamp", async () => {
    const index = path.join(root, "index.html");
    const packed = new Date("1985-10-26T08:15:00Z");
    await writeFile(index, '<script type="module" src="/old.js"></script>');
    await utimes(index, packed, packed);
    const cached = await request(express().use(express.static(root))).get("/").expect(200);

    const page = '<script type="module" src="/new.js"></script>';
    await writeFile(path.join(root, "new.js"), "export {};");
    await writeFile(index, page);
    await utimes(index, packed, packed);
    const api = request(createServer({ root, staticDir: root, testMode: true }));
    for (const url of ["/", "/index.html"]) {
      await api.get(url)
        .set("If-None-Match", cached.headers["etag"]!)
        .set("If-Modified-Since", cached.headers["last-modified"]!)
        .expect(200, page)
        .expect("Cache-Control", "no-store");
    }
    const script = await api.get("/new.js").expect(200).expect("Content-Type", /javascript/);
    await api.get("/new.js").set("If-None-Match", script.headers["etag"]!).expect(304);
  });

  async function withSseServer(
    handler: (port: number, abort: () => void) => Promise<void>
  ): Promise<void> {
    const app = createServer({ root, testMode: true });
    const server = app.listen(0);
    const port = (server.address() as { port: number }).port;
    const controller = new AbortController();
    try {
      await handler(port, () => controller.abort());
    } finally {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
  }

  it("delivers a live run event written between the history snapshot and replay completion", async () => {
    const runId = "70bb1695-0729-4a63-8334-083ec4146711";
    const snapshot = runEvents.readRunEvents;
    await runEvents.appendRunEvent(root, runId, { type: "tool_call", tool: "read_file" });
    const read = vi.spyOn(runEvents, "readRunEvents").mockImplementationOnce(async (...args) => {
      const history = await snapshot(...args);
      await runEvents.appendRunEvent(root, runId, { type: "tool_call", tool: "read_skill" });
      return history;
    });
    try {
      await withSseServer(async (port) => {
        const response = await fetch(`http://127.0.0.1:${port}/api/runs/${runId}/events`, {
          signal: AbortSignal.timeout(3_000)
        });
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader();
        try {
          let stream = "";
          while (!stream.includes("read_skill")) {
            const chunk = await reader.read();
            if (chunk.done) break;
            stream += chunk.value;
          }
          expect([...stream.matchAll(/^id: (\d+)$/gm)].map(match => match[1])).toEqual(["1", "2"]);
        } finally { await reader.cancel(); }
      });
    } finally { read.mockRestore(); }
  });

  it("returns SSE headers for /api/events", async () => {
    await withSseServer(async (port, abort) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: AbortSignal.timeout(2_000) });
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("text/event-stream");
      expect(res.headers.get("cache-control")).toContain("no-cache");
      abort();
      await res.body?.cancel();
    });
  });

  it("streams state-changed events over /api/events", async () => {
    await withSseServer(async (port, abort) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/events`, { signal: AbortSignal.timeout(2_000) });
      const reader = res.body?.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      const deadline = Date.now() + 1_500;
      while (Date.now() < deadline) {
        emitStateChange(taskScopes("task-1"));
        const chunk = await reader?.read();
        if (chunk?.value) buffer += decoder.decode(chunk.value, { stream: true });
        if (buffer.includes("event: state-changed")) break;
        await new Promise((resolve) => setTimeout(resolve, 25));
      }

      expect(buffer).toContain("event: state-changed");
      expect(buffer).toContain("tasks");
      abort();
      await reader?.cancel();
    });
  });

  it("lists skills and kernel sections", async () => {
    const app = createServer({ root, testMode: true });
    const res = await request(app).get("/api/skills").expect(200);
    expect(Array.isArray(res.body.skills)).toBe(true);
    expect(Array.isArray(res.body.kernelSections)).toBe(true);
    expect(res.body.skills.some((skill: { name: string }) => skill.name === "code-review")).toBe(true);
    expect(res.body.kernelSections).toContain("operating-principles");
  });

  it("returns a skill body and 404s unknown skills", async () => {
    const app = createServer({ root, testMode: true });
    const known = await request(app).get("/api/skills/code-review").expect(200);
    expect(known.body.name).toBe("code-review");
    expect(known.body.content).toContain("code-review");

    await request(app).get("/api/skills/not-a-real-skill").expect(404);
  });

  it("returns kernel markdown and 404s unknown sections", async () => {
    const app = createServer({ root, testMode: true });
    const known = await request(app).get("/api/kernel/operating-principles").expect(200);
    expect(known.body.name).toBe("operating-principles");
    expect(known.body.content.length).toBeGreaterThan(0);

    await request(app).get("/api/kernel/not-a-real-section").expect(404);
  });


  it("reports inflight task ids in /api/state", async () => {
    const app = createServer({ root, testMode: true });
    registerInflightTurn("task-live", new MockRunner());

    const res = await request(app).get("/api/state").expect(200);
    expect(res.body.inflightTaskIds).toContain("task-live");
  });

  it("returns aborted true when killing a run with a live inflight turn", async () => {
    const app = createServer({ root, testMode: true });
    const runner = new MockRunner();
    const task = await request(app)
      .post("/api/tasks")
      .send({
        title: "Inflight kill",
        description: "Exercise abortInflightTurn via HTTP.",
        agent: "codex",
        source: "manual",
        links: []
      })
      .expect(201);

    await approveTask(root, task.body.id);
    await updateTask(root, task.body.id, (current) => {
      const { executionPolicy: _executionPolicy, ...workflowRun } = current.workflowRun!;
      return { ...current, workflowRun };
    });
    await setTaskStatus(root, task.body.id, "running");
    const run = await createRun(root, {
      taskId: task.body.id,
      taskTitle: task.body.title,
      agent: "codex",
      status: "running",
      startedAt: new Date().toISOString(),
      artifacts: ["prompt.md", "log.txt"]
    });
    registerInflightTurn(task.body.id, runner);

    const killed = await request(app).post(`/api/runs/${run.id}/kill`).expect(200);
    expect(killed.body.aborted).toBe(true);
    expect(runner.aborted).toBe(true);
    expect(listInflightTaskIds()).toEqual([]);
  });
});
