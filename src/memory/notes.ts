import {
  exact, integer, label, nonBlank, normalize, requireValid, revisionEngine, scoreQuery,
  type RevisionEvent, type RevisionState,
} from "./engine.ts";

export type ProjectScope = { domain: "project"; store: string; project: string; generation: number };
export type ProjectNote = {
  title: string;
  body: string;
  appendTo?: number;
  type: string;
  tags: readonly string[];
  aliases: readonly string[];
  provenance: string;
};
export type NoteEvent = RevisionEvent<ProjectScope, ProjectNote>;
export type NoteState = RevisionState<ProjectScope, ProjectNote>;

function validateScope(scope: ProjectScope) {
  exact(scope, "domain", "store", "project", "generation");
  requireValid(scope.domain === "project" && label(scope.store) && label(scope.project) && integer(scope.generation));
}

function validateAssertion(note: ProjectNote) {
  exact(note, "title", "body", "type", "tags", "aliases", "provenance", ...("appendTo" in note ? ["appendTo"] : []));
  if ("appendTo" in note) requireValid(integer(note.appendTo!) && note.appendTo! > 0);
  requireValid(nonBlank(note.title) && typeof note.body === "string" && nonBlank(note.type) && nonBlank(note.provenance));
  requireValid(Array.isArray(note.tags) && [...note.tags].every(nonBlank));
  requireValid(Array.isArray(note.aliases) && note.aliases.length > 0 && [...note.aliases].every(nonBlank));
}

function history() {
  return { latest: new Map<string, number>(), owners: new Map<string, string>(), aliases: new Map<string, readonly string[]>() };
}

function observe({ latest, owners, aliases }: ReturnType<typeof history>, { subject, assertion, expectedRevision }: NoteEvent) {
  if (assertion.appendTo !== undefined) requireValid(latest.get(subject) === assertion.appendTo);
  latest.set(subject, expectedRevision + 1);
  const previous = aliases.get(subject) ?? [];
  requireValid(previous.every(alias => assertion.aliases.includes(alias)));
  aliases.set(subject, assertion.aliases);
  for (const id of [subject, ...assertion.aliases]) {
    const key = normalize(id);
    requireValid(!owners.has(key) || owners.get(key) === subject);
    owners.set(key, subject);
  }
  return false;
}

const engine = revisionEngine({
  validateScope, validateAssertion, key: row => row.subject, history, observe,
});

export const { createMemory: createNotes, reviseMemory: reviseNote } = engine;

function compose(state: NoteState, row: NoteState["revisions"][number]) {
  if (!row.assertion.appendTo) return row;
  const chunks = [row.assertion.body];
  let base = row.assertion.appendTo;
  while (base) {
    const earlier = state.revisions[base - 1]!.assertion;
    chunks.push(earlier.body);
    base = earlier.appendTo ?? 0;
  }
  const { appendTo: _base, ...assertion } = row.assertion;
  return { ...row, assertion: { ...assertion, body: chunks.reverse().join("") } };
}

export function listNotes(state: NoteState, scope: ProjectScope, now: number) {
  return engine.memoryAt(state, scope, now, now).map(row => compose(state, row));
}

export function readNote(state: NoteState, scope: ProjectScope, id: string, now: number, revision?: number) {
  const matches = (row: NoteEvent) => row.subject === id || row.assertion.aliases.includes(id);
  if (revision === undefined) return listNotes(state, scope, now).find(matches);
  const row = engine.revisionAt(state, scope, revision, now);
  return row && matches(row) ? compose(state, row) : undefined;
}

export function searchNotes(state: NoteState, scope: ProjectScope, question: string, now: number) {
  const score = scoreQuery(question);
  const query = normalize(question);
  return listNotes(state, scope, now).map(row => {
    const { title, body, type, tags, aliases } = row.assertion;
    const match = row.subject === question || aliases.some(alias => normalize(alias) === query);
    return { row, score: score([title, body, type, ...tags].join(" "), match) };
  }).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).map(hit => hit.row);
}
