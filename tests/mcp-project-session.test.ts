import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { openProjectSession } from "../src/mcp/project-session.ts";
import { projectOperations } from "../src/memory/project-operations.ts";
import { enroll, launch, type Request } from "./helpers/mcp-project-fixture.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mcp-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("publishes the project operations and preserves all independent tools without a session", async () => {
  await launch({ HARNESS_ROOT: root }, async request => {
    expect((await request("initialize")).result.serverInfo.name).toBe("mission-control");
    const { tools } = (await request("tools/list")).result;
    const definitions = tools.map(({ annotations, ...definition }) => {
      expect(typeof annotations?.readOnlyHint).toBe("boolean");
      return definition;
    });
    expect(definitions.slice(0, 5)).toEqual(projectOperations);
    expect(tools).toHaveLength(19);
    // Pin the complete independent tool definitions from the previous server.
    expect(createHash("sha256").update(JSON.stringify(definitions.slice(5))).digest("hex"))
      .toBe("d86d5325eb8147bcedf91204a250663004ce0414b454f1b83608864a2e075901");
    await deniedAll(request);
  });
}, 30000);

const note = { slug: "sample", title: "Canary", content: "canary body", rationale: "fixture" };
const probes = [
  ["project_memory_search", { query: "canary" }],
  ["project_evidence_search", { query: "canary" }],
  ["project_memory_read", { id: note.slug }],
  ["project_memory_list", {}],
  ["project_memory_capture", { ...note, slug: "unexpected" }]
] as const;

async function denied(request: Request, name: string, args: object) {
  const reply = await request("tools/call", { name, arguments: args });
  expect(reply.error, name).toMatchObject({ code: -32000 });
  expect(reply.result).toBeUndefined();
}

async function deniedAll(request: Request) {
  for (const [name, args] of probes) await denied(request, name, args);
}

async function invoke(request: Request, name: string, args: object) {
  const reply = await request("tools/call", { name, arguments: args });
  expect(reply.error, name).toBeUndefined();
  return JSON.parse(reply.result.content[0].text);
}

it("rejects a changed run and expires an active session", async () => {
  const store = await enroll(root, "alpha");
  let now = Date.now();
  const session = await openProjectSession({
    root, runId: randomUUID(), store, current: async () => store, clock: () => now, expiresAt: now + 60000
  });
  try {
    await launch({ ...session.env, HARNESS_RUN_ID: randomUUID() }, deniedAll);
    await launch(session.env, async request => {
      expect(await invoke(request, "project_memory_capture", note)).toMatchObject({ captured: true });
      now += 60001;
      await deniedAll(request);
    });
  } finally {
    await session.close();
  }
}, 30000);

it("lists tasks without Sam or a project session", async () => {
  await launch({ HARNESS_ROOT: root }, async request => {
    expect(await invoke(request, "list_tasks", {})).toEqual([]);
  });
});

it("isolates notes across enrolled projects, changed hints and retired sessions", async () => {
  const pages = join(root, "data/state/projects/alpha/memory/pages");
  await mkdir(pages, { recursive: true });
  await writeFile(join(pages, "legacy.md"), "canary legacy");
  const alpha = await enroll(root, "alpha");
  const beta = await enroll(root, "beta");
  const other = await openProjectSession({ root, runId: randomUUID(), store: beta, current: async () => beta });
  let foreignId = "";
  try {
    await launch(other.env, async request => {
      const row = await invoke(request, "project_memory_capture", { ...note, slug: "foreign" });
      expect(row.projectId).toBe("beta");
      foreignId = row.id;
    });
  } finally {
    await other.close();
  }
  const runId = randomUUID();
  let active = alpha;
  const session = await openProjectSession({ root, runId, store: alpha, current: async () => active });
  const { env } = session;
  try {
    await launch(env, async request => {
      const saved = await invoke(request, "project_memory_capture", note);
      const { id, revision } = saved;
      expect(saved).toMatchObject({ projectId: "alpha", revision: 1 });
      expect(await invoke(request, "project_memory_read", { id: note.slug, revision }))
        .toMatchObject({ id, content: expect.stringContaining(note.content), provenance: "run:" + runId });
      expect(await invoke(request, "project_memory_search", { query: "canary" })).toEqual([expect.objectContaining({ id })]);
      expect(await invoke(request, "project_evidence_search", { query: "canary" }))
        .toEqual([expect.objectContaining({ projectId: "alpha", snippet: "canary alpha" })]);
      const update = { ...note, content: "revision two", id, expectedRevision: revision };
      expect(await invoke(request, "project_memory_capture", update)).toMatchObject({ id, revision: 2 });
      await denied(request, "project_memory_capture", update);
      await denied(request, "project_memory_read", { id, revision });
      for (const alias of [foreignId, "foreign", "../beta/foreign", "legacy"]) {
        await denied(request, "project_memory_read", { id: alias });
      }
      await denied(request, "project_memory_capture", { ...update, id: foreignId, slug: "foreign" });
      await denied(request, "project_memory_list", { projectId: "beta" });
      expect(await invoke(request, "project_memory_read", { id })).toMatchObject({ revision: 2 });
    });
    await launch({ ...env, HARNESS_PROJECT_ID: "" }, deniedAll);
    await launch({ ...env, HARNESS_PROJECT_ID: "beta" }, deniedAll);
    await launch(env, deniedAll, [root, runId, "beta"]);
    await launch({ HARNESS_ROOT: root, HARNESS_RUN_ID: runId, HARNESS_PROJECT_ID: "alpha" }, deniedAll);
    await launch(env, async request => {
      expect(await invoke(request, "project_memory_list", {})).toEqual([expect.objectContaining({ revision: 2 })]);
      active = { ...alpha, scope: { ...alpha.scope, generation: 2 } };
      await deniedAll(request);
      active = beta;
      await deniedAll(request);
    });
  } finally {
    await session.close();
  }
  active = alpha;
  await launch(env, deniedAll);
  expect(await readdir(pages)).toEqual(["legacy.md"]);
  expect(await readFile(join(pages, "legacy.md"), "utf8")).toBe("canary legacy");
}, 60000);
