import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, getTask } from "../src/core/tasks/tasks.ts";
import { createServer } from "../src/server/app.ts";
import { rmRoot } from "./helpers/rm-root.ts";

it("previews and dismisses only selected imported GitHub PR plans, preserving history", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "legacy-pr-"));
  try {
    await ensureHarnessRepository(root);
    const app = createServer({ root, testMode: true });
    const create = (url: string, source: "manual" | "github" = "github") => createTask(root, {
      title: "Existing plan", description: "Imported work", source, links: [{ label: "#1", url }]
    });
    const url = "https://github.com/acme/repo/pull/1";
    const pr = await create(url);
    const issue = await create(url.replace("/pull/", "/issues/"));
    const manual = await create(url, "manual");
    const route = "/api/connectors/legacy-pr-plans";
    expect((await request(app).get(route).expect(200)).body).toEqual([{ id: pr.id, title: pr.title, url }]);
    await request(app).post(route + "/dismiss").send({ ids: [issue.id, manual.id, pr.id] }).expect(200, { dismissed: 1 });
    await request(app).post(route + "/dismiss").send({ ids: [pr.id] }).expect(200, { dismissed: 0 });
    expect((await getTask(root, pr.id))?.resolution).toBe("cancelled");
    expect((await getTask(root, issue.id))?.resolution).toBeUndefined();
    await request(app).get(route).expect(200, []);
  } finally {
    await rmRoot(root);
  }
});
