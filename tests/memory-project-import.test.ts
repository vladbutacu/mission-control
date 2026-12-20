import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs, { link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { TOOL_DEFS } from "../src/mcp/tool-registry.ts";
import { switchToLegacyLayout, writeLegacyPage, readLegacyPage } from "./helpers/memory-legacy.ts";
import * as store from "../src/memory/project-store.ts";
import * as source from "../src/memory/project-source.ts";
import { importProjectMemory, readProjectImport } from "../src/memory/project-import.ts";
import { readProjectEvidence } from "../src/memory/project-evidence.ts";

let dir: string;
let root: string;
let alpha: store.ProjectStore;
let beta: store.ProjectStore;
const file = "data/state/projects/alpha/memory/pages/team/plan.md";
const page = { slug: "team/plan", title: "Plan", type: "decision", tags: ["first"], content: "Résumé\r\nα" };

function destination(project: string): store.ProjectStore {
  return {
    scope: { domain: "project", generation: 3, store: project, project },
    deletionGeneration: 4,
    path: join(dir, project + ".db"),
    key: randomBytes(32),
    create: true,
  };
}

async function seed(path: string, value: string | Buffer) {
  await mkdir(dirname(join(root, path)), { recursive: true });
  await writeFile(join(root, path), value);
}

function stage(...destinations: store.ProjectStore[]) {
  return importProjectMemory({ root, destinations, tools: TOOL_DEFS });
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "project-import-"));
  root = join(dir, "source");
  await mkdir(root);
  await ensureHarnessRepository(root);
  await switchToLegacyLayout(root);
  await seed("data/state/projects.json", '[{"id":"alpha"},{"id":"beta"}]');
  alpha = destination("alpha");
  beta = destination("beta");
  await writeLegacyPage(root, "alpha", page);
});

afterEach(async () => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  await rm(dir, { recursive: true, force: true });
});

it("reconciles exact bytes and aliases and leaves the previous reader usable", async () => {
  const before = await readLegacyPage(root, "alpha", page.slug);
  const bytes = await readFile(join(root, file));
  const result = await stage(alpha);
  expect(result).toMatchObject({
    imported: 1,
    unchanged: 0,
    blocked: [],
    receipts: [
      {
        scope: alpha.scope,
        deletionGeneration: 4,
        file,
        slug: page.slug,
        digest: createHash("sha256").update(bytes).digest("hex"),
      },
    ],
  });
  expect(await stage(alpha)).toMatchObject({ imported: 0, unchanged: 1, receipts: result.receipts });
  await store.withProjectNotes(alpha, (notes) => {
    const row = notes.read(page.slug, Date.now())!;
    expect(row.assertion).toEqual({
      title: page.title,
      body: page.content,
      type: page.type,
      tags: page.tags,
      aliases: [page.slug],
      provenance: file,
    });
    expect(notes.search("résumé", Date.now())).toEqual([row]);
    expect(readProjectImport(notes, row.subject)).toEqual({
      ...result.receipts[0],
      rawBase64: bytes.toString("base64"),
      updatedAt: before.updatedAt,
    });
  });
  expect(await readFile(join(root, file))).toEqual(bytes);
  expect(await readLegacyPage(root, "alpha", page.slug)).toEqual(before);
});

it("accounts for quarantine, malformed pages, invalid bytes and duplicate slugs", async () => {
  await seed(file.replace("plan.md", "copy.md"), await readFile(join(root, file)));
  await seed(file.replace("plan.md", "broken.md"), "---\ntitle: invalid\n---\n");
  await seed(file.replace("plan.md", "encoding.md"), Buffer.from([255]));
  await seed("data/memory/pages/unassigned.md", "private");
  await seed(file.replace("alpha", "unknown"), "orphan");
  await writeLegacyPage(root, "beta", page);
  const result = await stage(alpha);
  expect(result.blocked.map((item) => item.reason).sort()).toEqual([
    "duplicate slug",
    "duplicate slug",
    "invalid encoding",
    "malformed page",
    "missing destination",
    "quarantine",
    "quarantine",
  ]);
  expect(result.imported).toBe(0);
});

it("rebuilds current scoped evidence without copying an old index", async () => {
  await seed("data/state/projects/alpha/memory-index/documents.json", "old");
  await seed(
    "data/state/tasks.json",
    JSON.stringify([
      { id: "1", projectId: "alpha", title: "Current", description: "detail" },
      { id: "2", projectId: "beta", title: "Other" },
      { id: "3", projectId: "alpha", title: "Change", label: "proposal" },
    ]),
  );
  await seed(
    "data/state/projects/alpha/runs.json",
    '[{"projectId":"alpha","taskTitle":"Started","id":"12345678-1234-1234-1234-123456789abc"}]',
  );
  expect((await stage(alpha)).rebuilt).toBe(3);
  const documents = await store.withProjectNotes(alpha, readProjectEvidence);
  expect(documents.map((item) => item.id).sort()).toEqual([
    "proposal:3",
    "run:12345678-1234-1234-1234-123456789abc",
    "task:1",
  ]);
  await seed("data/state/tasks.json", "[]");
  expect((await stage(alpha)).rebuilt).toBe(1);
  expect(await store.withProjectNotes(alpha, readProjectEvidence)).toMatchObject([
    { id: "run:12345678-1234-1234-1234-123456789abc" },
  ]);
});

it("restarts after interruption between scopes with identical slugs", async () => {
  await writeLegacyPage(root, "beta", { ...page, content: "other" });
  await expect(stage(alpha, { ...beta, create: false })).rejects.toThrow();
  expect(await store.withProjectNotes(alpha, (notes) => notes.revision)).toBe(1);
  expect(await stage(alpha, beta)).toMatchObject({ imported: 1, unchanged: 1 });
  expect(await store.withProjectNotes(beta, (notes) => notes.read(page.slug, Date.now())?.assertion.body)).toBe(
    "other",
  );
  expect(await stage(alpha, beta)).toMatchObject({ imported: 0, unchanged: 2 });
});

it("rejects changed source snapshots and stale deletion generations", async () => {
  await stage(alpha);
  await expect(stage({ ...alpha, deletionGeneration: 5 })).rejects.toThrow();
  await seed(file, (await readFile(join(root, file), "utf8")) + "edit");
  await expect(stage(alpha)).rejects.toThrow(/changed/);
  await rm(join(root, file));
  await expect(stage(alpha)).rejects.toThrow(/changed/);
});

it("refuses overlapping destinations and ambiguous scopes before writing", async () => {
  await expect(stage(alpha, alpha)).rejects.toThrow();
  await expect(stage(alpha, { ...beta, path: alpha.path })).rejects.toThrow();
  await expect(stage({ ...alpha, path: join(root, "notes.db") })).rejects.toThrow();
  await expect(readFile(alpha.path)).rejects.toMatchObject({ code: "ENOENT" });
});

it("rolls back both note and receipt on an edit during staging", async () => {
  const scan = source.scanSource;
  const bytes = await readFile(join(root, file));
  vi.spyOn(source, "scanSource").mockImplementationOnce(async (...args) => {
    const snapshot = await scan(...args);
    await seed(file, Buffer.concat([bytes, Buffer.from("change")]));
    return snapshot;
  });
  await expect(stage(alpha)).rejects.toThrow(/source changed/);
  await store.withProjectNotes(alpha, (notes) => {
    expect(notes.revision).toBe(0);
    expect(notes.getMetadata("project-import")).toBeUndefined();
  });
  await seed(file, bytes);
  expect((await stage(alpha)).imported).toBe(1);
});

it("denies a retry when a staged note has a later correction", async () => {
  await stage(alpha);
  await store.withProjectNotes(alpha, (notes) => {
    const row = notes.read(page.slug, Date.now())!;
    notes.revise(
      {
        subject: row.subject,
        scope: alpha.scope,
        requestId: "edit",
        expectedRevision: 1,
        from: 0,
        until: null,
        assertion: { ...row.assertion, body: "correction" },
      },
      Date.now(),
    );
  });
  await expect(stage(alpha)).rejects.toThrow(/changed/);
  expect(await store.withProjectNotes(alpha, (notes) => notes.read(page.slug, Date.now())?.assertion.body)).toBe(
    "correction",
  );
});

it("refuses a receipt with substituted source bytes", async () => {
  const result = await stage(alpha);
  await store.withProjectNotes(alpha, (notes) => {
    const id = result.receipts[0]!.id;
    notes.setMetadata("import:" + id, JSON.stringify({ ...readProjectImport(notes, id), rawBase64: "wrong" }));
  });
  await expect(stage(alpha)).rejects.toThrow(/record changed/);
});

it("pins destination identities for the whole scan", async () => {
  const pending = stage(alpha);
  alpha.scope.project = "beta";
  expect((await pending).receipts[0]?.scope.project).toBe("alpha");
});

it("resumes after link publication in a fresh importer process", async () => {
  alpha.key = Buffer.alloc(32, 1);
  beta.key = Buffer.alloc(32, 2);
  await writeLegacyPage(root, "beta", { ...page, content: "beta only" });
  const run = (phase: string) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL("./helpers/project-import-worker.ts", import.meta.url)), root, JSON.stringify(TOOL_DEFS.map(({ name }) => ({ name }))), phase],
      { encoding: "utf8" },
    );
  const interrupted = run("interrupt");
  expect(interrupted.status, interrupted.stderr).toBe(72);
  expect((await lstat(beta.path)).nlink).toBe(2);
  const resumed = run("resume");
  expect(resumed.status, resumed.stderr).toBe(0);
  expect(JSON.parse(resumed.stdout)).toMatchObject({ imported: 1, unchanged: 1, blocked: [] });
  expect((await lstat(beta.path)).nlink).toBe(1);
  expect(await stage(alpha, beta)).toMatchObject({
    imported: 0,
    unchanged: 2,
    receipts: JSON.parse(resumed.stdout).receipts,
  });
  for (const project of [alpha, beta]) {
    expect(await store.withProjectNotes(project, (notes) => notes.revision)).toBe(1);
    expect((await readLegacyPage(root, project.scope.project, page.slug)).content).toBe(
      project === alpha ? page.content : "beta only",
    );
  }
});

it("refuses an unrelated hard link without changing the note store or sibling", async () => {
  await store.withProjectNotes(alpha, () => undefined);
  const sibling = join(dir, "unrelated.db");
  await link(alpha.path, sibling);
  const before = await readFile(alpha.path);
  await expect(stage(alpha)).rejects.toThrow();
  expect((await lstat(alpha.path)).nlink).toBe(2);
  expect(await readFile(sibling)).toEqual(before);
  expect(await readFile(alpha.path)).toEqual(before);
  expect(await store.withProjectNotes(alpha, (notes) => notes.revision)).toBe(0);
});

it("validates each populated destination without rescanning all projects per transaction", async () => {
  const projects = Array.from({ length: 5 }, (_, i) => ({ id: i ? "other" + i : "alpha" }));
  await seed("data/state/projects.json", JSON.stringify(projects));
  await seed("data/state/tasks.json", JSON.stringify(projects.flatMap(({ id: projectId }) =>
    Array.from({ length: 100 }, (_, i) => ({ projectId, id: String(i), title: "title", description: "x".repeat(500) }))
  )));
  for (const { id } of projects) await writeLegacyPage(root, id, page);
  const reads = vi.spyOn(fs, "readFile");
  const listings = vi.spyOn(fs, "readdir");
  syncBuiltinESMExports();
  expect(await stage(...projects.map(({ id }) => destination(id)))).toMatchObject({ imported: 5, rebuilt: 500 });
  expect.soft(reads.mock.calls.filter(([path]) => path === join(root, "data/state/projects.json"))).toHaveLength(2);
  expect(listings.mock.calls.filter(([path]) => path === join(root, "data/state/projects"))).toHaveLength(2);
});

it.each(["overwrite", "replace", "delete"])("rolls back a registry %s during staging and resumes", async mode => {
  const registry = "data/state/projects.json";
  const original = await readFile(join(root, registry));
  const changed = original.toString().replace("beta", "zeta");
  const scan = source.scanSource;
  vi.spyOn(source, "scanSource").mockImplementationOnce(async (...args) => {
    const snapshot = await scan(...args);
    if (mode === "delete") await rm(join(root, registry));
    else if (mode === "replace") {
      await seed(registry + ".next", changed);
      await rename(join(root, registry + ".next"), join(root, registry));
    } else await seed(registry, changed);
    return snapshot;
  });
  await expect(stage(alpha)).rejects.toThrow(/changed|Unknown project/);
  await store.withProjectNotes(alpha, notes => {
    expect(notes.revision).toBe(0);
    expect(notes.getMetadata("project-import")).toBeUndefined();
  });
  await seed(registry, original);
  expect((await stage(alpha)).imported).toBe(1);
});

it.each(['[{"id":"alpha"},{"id":"alpha"}]', '[{"id":"beta"}]', '[{"id":"../alpha"}]'])(
  "rejects duplicate, missing or invalid owners before staging %s", async registry => {
    await seed("data/state/projects.json", registry);
    await expect(stage(alpha)).rejects.toThrow(/duplicate project|Unknown project/);
    await expect(lstat(alpha.path)).rejects.toMatchObject({ code: "ENOENT" });
  },
);

it("rejects a registry change while the final source scan finishes", async () => {
  const scan = source.scanSource;
  let fullScans = 0;
  vi.spyOn(source, "scanSource").mockImplementation(async (...args) => {
    const snapshot = await scan(...args);
    if (args[2].length === 2 && ++fullScans === 2) await seed("data/state/projects.json", '[{"id":"alpha"}]');
    return snapshot;
  });
  await expect(stage(alpha, beta)).rejects.toThrow("source changed");
});

it("rechecks earlier projects before accepting a multi-project import", async () => {
  const scan = source.scanSource;
  let changed = false;
  vi.spyOn(source, "scanSource").mockImplementation(async (...args) => {
    const snapshot = await scan(...args);
    if (args[2][0] === "beta" && !changed) {
      changed = true;
      await writeLegacyPage(root, "alpha", { ...page, content: "changed" });
    }
    return snapshot;
  });
  await expect(stage(alpha, beta)).rejects.toThrow("source changed");
});
