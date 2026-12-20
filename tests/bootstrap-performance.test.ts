import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { vi } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import * as assets from "../src/core/bootstrap/runtime-assets/index.ts";
import { loadHarnessSettings } from "../src/core/settings.ts";
import { listTasks } from "../src/core/tasks/store.ts";
import { createServer } from "../src/server/app.ts";

it("serves warm reads without repeating asset migrations and still enforces the generation guard", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "mc-warm-"));
  const migrate = vi.spyOn(assets, "migrateRuntimeAssets");
  try {
    await ensureHarnessRepository(root);
    const app = createServer({ root, testMode: true });
    const read = () => request(app).get("/api/state").set("Host", "localhost:4827").expect(200);
    await read();
    migrate.mockClear();
    await loadHarnessSettings(root);
    await listTasks(root);
    await read();
    expect(migrate).not.toHaveBeenCalled();

    const marker = path.join(root, "data/memory/pages");
    const previous = JSON.parse(await readFile(marker, "utf8"));
    await writeFile(marker, JSON.stringify({ ...previous, state: "switching" }));
    await expect(loadHarnessSettings(root)).rejects.toThrow("memory upgrade");
    await writeFile(marker, JSON.stringify({ ...previous, id: crypto.randomUUID() }));
    await loadHarnessSettings(root);
    expect(migrate).toHaveBeenCalledTimes(1);

    migrate.mockRejectedValueOnce(new Error("interrupted"));
    await expect(ensureHarnessRepository(root)).rejects.toThrow("interrupted");
    await loadHarnessSettings(root);
    expect(migrate).toHaveBeenCalledTimes(3);
  } finally {
    migrate.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
});
