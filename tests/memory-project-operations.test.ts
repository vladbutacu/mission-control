import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { executeProjectOperation } from "../src/memory/project-operations.ts";
import { withProjectNotes, type ProjectNotes } from "../src/memory/project-store.ts";

const scope = { domain: "project", store: "alpha", project: "canary-project", generation: 1 } as const;
const draft = { slug: "build/notes", title: "Build", content: "  sample\r\n", rationale: "", tags: ["CI"], type: "decision" };

async function fixture(work: (notes: ProjectNotes) => void) {
  const root = await mkdtemp(join(tmpdir(), "project-operations-"));
  try {
    await withProjectNotes({ path: join(root, "notes.db"), key: randomBytes(32), create: true, scope, deletionGeneration: 0 }, work);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function call(notes: ProjectNotes, op: string, args: Record<string, unknown>) {
  return executeProjectOperation(notes, scope, "run-test", "project_" + op, args, 100);
}

it("reads exact captured content and metadata by opaque ID", () => fixture(notes => {
  const captured = call(notes, "memory_capture", draft) as { id: string };
  expect(captured).toMatchObject({ id: expect.any(String), revision: 1, captured: true, projectId: scope.project });
  expect(captured.id).not.toContain(draft.slug);
  expect(call(notes, "memory_read", { id: captured.id })).toEqual({
    id: captured.id, projectId: scope.project, revision: 1, aliases: [draft.slug], title: draft.title,
    content: draft.content, provenance: "run:run-test", tags: draft.tags, type: draft.type,
  });
}));

it("updates only the current ID and revision through an existing alias", () => fixture(notes => {
  const aliases = ["legacy", draft.slug];
  const id = randomBytes(16).toString("hex");
  notes.revise({ scope, subject: id, requestId: "import", expectedRevision: 0, from: 1, until: null,
    assertion: { title: "Old", body: "historical", tags: ["CI"], type: "decision", aliases, provenance: "import" } }, 1);
  call(notes, "memory_capture", { ...draft, slug: "other" });
  const update = { slug: draft.slug, title: "New", content: "updated", rationale: "why", id, expectedRevision: 1 };
  for (const bad of [draft, { ...update, id: "legacy" }, { ...update, slug: "forged" },
    { ...update, slug: "other" }, { ...draft, slug: "LEGACY" }, { ...update, expectedRevision: 2 }]) {
    expect(() => call(notes, "memory_capture", bad)).toThrow();
  }
  expect(notes.revision).toBe(2);
  expect(call(notes, "memory_capture", update)).toMatchObject({ id, revision: 3, aliases });
  expect(call(notes, "memory_read", { id: "legacy", revision: 3 })).toMatchObject({
    id, aliases, title: "New", content: "updated\n\n## Rationale\n\nwhy", tags: draft.tags, type: draft.type,
  });
  expect(() => call(notes, "memory_read", { id, revision: 1 })).toThrow();
  expect(() => call(notes, "memory_capture", update)).toThrow();
  expect(call(notes, "memory_search", { query: "historical" })).toEqual([]);
  expect(notes.revision).toBe(3);
}));

it("filters by alias and searches only the selected evidence or notes", () => fixture(notes => {
  const { id } = call(notes, "memory_capture", draft) as { id: string };
  call(notes, "memory_capture", { ...draft, slug: "other" });
  notes.setMetadata("project-evidence", JSON.stringify([
    { id: "proposal:one", title: "Canary", sourceType: "proposal", content: "Canary evidence" },
  ]));
  const result = [expect.objectContaining({ id, revision: 1, projectId: scope.project })];
  expect(call(notes, "memory_list", { prefix: "build/" })).toEqual(result);
  expect(call(notes, "memory_search", { query: draft.slug, limit: 1 })).toEqual(result);
  expect(call(notes, "memory_search", { query: "evidence" })).toEqual([]);
  expect(call(notes, "evidence_search", { query: "sample" })).toEqual([]);
  expect(call(notes, "evidence_search", { query: "evidence" })).toEqual([
    expect.objectContaining({ id: expect.stringMatching(/^[a-f0-9]{64}$/), sourceType: "proposal", projectId: scope.project }),
  ]);
}));

it("rejects malformed calls and scope overrides without writing", () => fixture(notes => {
  for (const fields of [{ slug: "../bad" }, { slug: "" }, { type: null }, { tags: ["a", 0] },
    { content: false }, { projectId: "other" }, { aliases: ["other"] }, { id: "forged" }]) {
    expect(() => call(notes, "memory_capture", { ...draft, ...fields })).toThrow();
  }
  expect(() => call(notes, "memory_list", { limit: -1 })).toThrow();
  expect(() => call(notes, "memory_read", { id: "foreign" })).toThrow();
  expect(() => call(notes, "evidence_search", { query: "x", project: "other" })).toThrow();
  expect(() => call(notes, "unknown", {})).toThrow();
  expect(notes.revision).toBe(0);
}));
