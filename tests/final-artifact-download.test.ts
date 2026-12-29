import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import request from "supertest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

it("serves a report from a hidden harness root while keeping dotfiles private", async () => {
  const root = await mkdtemp(join(tmpdir(), ".mc-report-"));
  try {
    await ensureHarnessRepository(root);
    const id = "14500000-0000-4000-8000-000000000001";
    const dir = join(root, "data", "runs", id);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "summary.md"), "Report");
    await writeFile(join(dir, ".private"), "Private");
    const app = createServer({ root, testMode: true });
    const report = await request(app).get("/api/runs/" + id + "/artifacts/summary.md").expect(200);
    expect(report.text).toBe("Report");
    const hidden = await request(app).get("/api/runs/" + id + "/artifacts/.private");
    expect(hidden.status).toBeGreaterThanOrEqual(400);
  } finally { await rm(root, { force: true, recursive: true }); }
});
