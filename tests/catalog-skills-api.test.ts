import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createServer } from "../src/server/app.ts";

describe("catalog skills api: create and text search", () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-catalog-skills-"));
    await ensureHarnessRepository(root);
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("creates a skill under the harness root with frontmatter and lists it", async () => {
    const app = createServer({ root });
    const res = await request(app)
      .post("/api/skills")
      .send({ name: "release-notes", description: "Write release notes\nfrom a changelog.", category: "domain", content: "# Release notes\n\nSteps.\n" });
    expect(res.status).toBe(201);
    const file = await readFile(path.join(root, "skills", "release-notes", "SKILL.md"), "utf8");
    expect(file).toBe(
      "---\nname: release-notes\ndescription: Write release notes from a changelog.\ncategory: domain\n---\n\n# Release notes\n\nSteps.\n"
    );
    const list = await request(app).get("/api/skills");
    const created = (list.body as { skills: { name: string; category: string }[] }).skills.find((s) => s.name === "release-notes");
    expect(created).toMatchObject({ category: "domain" });
  });

  it("returns 409 for a duplicate and 400 for a bad name or missing description", async () => {
    const app = createServer({ root });
    const input = { name: "content-production", description: "Local review", content: "Operator review criteria." };
    const external = await request(app).get("/api/skills/agentkit%3Awriting%2Freferences%2Fprose.md").expect(200);
    await request(app).post("/api/skills").send(input).expect(201);
    await request(app).post("/api/skills").send(input).expect(409);
    expect((await request(app).get("/api/skills/content-production")).body.content).toContain(input.content);
    expect((await request(app).get("/api/skills/agentkit%3Awriting%2Freferences%2Fprose.md")).body.content).toBe(external.body.content);
    expect((await request(app).post("/api/skills").send({ name: "../escape", description: "x", content: "y" })).status).toBe(400);
    expect((await request(app).post("/api/skills").send({ name: "Bad Name", description: "x", content: "y" })).status).toBe(400);
    expect((await request(app).post("/api/skills").send({ name: "ok-name", description: " ", content: "y" })).status).toBe(400);
    expect((await request(app).post("/api/skills").send({ name: "ok-name" })).status).toBe(400);
  });

  it("?q= adds textMatches from skill bodies only; without q the field is absent", async () => {
    const app = createServer({ root });
    await request(app).post("/api/skills").send({ name: "zebra-skill", description: "plain", content: "Mentions quokkaword in the body.\n" });
    const hit = await request(app).get("/api/skills").query({ q: "QUOKKAWORD" });
    expect((hit.body as { textMatches: string[] }).textMatches).toEqual(["zebra-skill"]);
    // frontmatter text is not body text
    const fm = await request(app).get("/api/skills").query({ q: "description: plain" });
    expect((fm.body as { textMatches: string[] }).textMatches).toEqual([]);
    const none = await request(app).get("/api/skills");
    expect(none.body).not.toHaveProperty("textMatches");
  });
});
