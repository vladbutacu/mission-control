import { expect, it } from "vitest";
import { createMemory, reviseMemory, memoryAt } from "../src/assistant/memory-revisions.ts";
import { retrieveEvidence } from "../src/assistant/memory-retrieval.ts";
import { createNotes, reviseNote, listNotes, readNote, searchNotes } from "../src/memory/notes.ts";

const scope = { domain: "project", store: "same", project: "same", generation: 1 } as const;
const personal = { owner: "same", account: "same", generation: 1 };
const base = { requestId: "one", subject: "id", expectedRevision: 0, from: 0, until: null };
const note = { title: "Shared", body: " project-only\n", type: "decision", tags: ["tag"],
  aliases: ["slug"], provenance: "import:1" };
const event = { ...base, scope, assertion: note };

it("isolates matching ids, aliases and queries and retains authored notes", () => {
  const notes = reviseNote(createNotes(scope), scope, event, 1);
  const state = reviseMemory(createMemory(personal), personal, { ...base, scope: personal,
    assertion: { kind: "quote", speaker: "user", text: "Shared private-only" } }, 1);
  const snapshot = { state, scope: personal, now: 1, access: new Map([[1, { alias: "slug" }]]) };
  const later = 30 * 86400000;
  for (const question of ["Shared", "slug"]) {
    expect(retrieveEvidence(snapshot, { question }).evidence.map(row => row.assertion))
      .toEqual([{ kind: "quote", speaker: "user", text: "Shared private-only" }]);
    expect(retrieveEvidence({ ...snapshot, now: later }, { question }).evidence).toEqual([]);
    expect(searchNotes(notes, scope, question, later).map(row => row.assertion)).toEqual([note]);
  }
  expect(() => memoryAt(notes as never, personal, 1, 1)).toThrow();
  expect(() => listNotes(state as never, scope, 1)).toThrow();
});

it("preserves exact versions and stable aliases across edits", () => {
  const first = reviseNote(createNotes(scope), scope, event, 1);
  const edit = { ...event, expectedRevision: 1, requestId: "two",
    assertion: { ...note, body: "edited", aliases: ["slug", "next"] } };
  const second = reviseNote(first, scope, edit, 2);
  expect(reviseNote(second, scope, edit, 3)).toBe(second);
  expect(readNote(second, scope, "slug", 2)?.assertion).toEqual(edit.assertion);
  expect(readNote(second, scope, "id", 2, 1)?.assertion).toEqual(note);
  expect(readNote(second, scope, "other", 2, 1)).toBeUndefined();
  expect(readNote(second, scope, "id", 1, 2)).toBeUndefined();
  expect(searchNotes(second, scope, "edited", 1)).toEqual([]);
  expect(() => reviseNote(first, scope, { ...edit, subject: "another" }, 2)).toThrow();
  expect(() => reviseNote(first, scope, { ...edit, assertion: { ...note, aliases: ["new"] } }, 2)).toThrow();
});

it("checks project, store, generation and domain for every operation", () => {
  const notes = reviseNote(createNotes(scope), scope, event, 1);
  for (const change of [{ project: "other" }, { store: "other" }, { generation: 2 }, { domain: "private" as never }]) {
    const wrong = { ...scope, ...change };
    expect(() => listNotes(notes, wrong, 1)).toThrow();
    expect(() => readNote(notes, wrong, "slug", 1, 1)).toThrow();
    expect(() => searchNotes(notes, wrong, "Shared", 1)).toThrow();
    expect(() => reviseNote(notes, wrong, event, 1)).toThrow();
    expect(() => reviseNote(createNotes(scope), scope, { ...event, scope: wrong }, 1)).toThrow();
  }
});
