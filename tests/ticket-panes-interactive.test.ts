import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";
import { beginInteractiveWait, resetInteractiveControlForTests } from "../src/terminal/interactive-control.ts";

it("rejects completion from a superseded interactive run", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "ticket-panes-interactive-"));
  try {
    await ensureHarnessRepository(root);
    const app = createServer({ root, testMode: true });
    const old = beginInteractiveWait("ticket", { runId: "old" });
    const current = beginInteractiveWait("ticket", { runId: "new" });
    await expect(old).resolves.toMatchObject({ kind: "aborted" });
    await request(app).post("/api/tasks/ticket/interactive/complete").send({ outcome: "done", runId: "old" }).expect(409);
    await request(app).post("/api/tasks/ticket/interactive/complete").send({ outcome: "done", runId: "new" }).expect(200);
    await expect(current).resolves.toEqual({ kind: "done" });
  } finally {
    resetInteractiveControlForTests();
    await rm(root, { recursive: true, force: true });
  }
});
