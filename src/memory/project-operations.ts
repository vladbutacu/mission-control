import { createHash, randomUUID } from "node:crypto";
import { integer, label, nonBlank, requireValid, scoreQuery } from "./engine.ts";
import type { ProjectScope } from "./notes.ts";
import { readProjectEvidence } from "./project-evidence.ts";
import type { ProjectNotes } from "./project-store.ts";

const text = { type: "string" };
const version = { type: "integer", minimum: 1 };
const search = { query: text, limit: version };

function operation(name: string, description: string, properties: Record<string, unknown>, required: string[] = []) {
  return { name, description, inputSchema: { type: "object", properties, required, additionalProperties: false } };
}

export const projectOperations = [
  operation("project_memory_search", "Search current project notes.", search, ["query"]),
  operation("project_evidence_search", "Search project tasks, proposals and runs.", search, ["query"]),
  operation("project_memory_read", "Read the current note by ID or exact alias. Supply revision to reject a changed note.",
    { id: text, revision: version }, ["id"]),
  operation("project_memory_list", "List project notes by optional alias prefix.", { prefix: text, limit: version }),
  operation("project_memory_capture", "Save a local project note. To update, pass its ID, current expectedRevision and existing slug.",
    { slug: text, title: text, content: text, rationale: text, type: text, tags: { type: "array", items: text },
      id: text, expectedRevision: version }, ["slug", "title", "content", "rationale"]),
];

type Row = ReturnType<ProjectNotes["list"]>[number];

function summary({ subject, scope, revision, assertion }: Row) {
  const { aliases, title, type, tags } = assertion;
  return { id: subject, projectId: scope.project, revision, aliases, title, type, tags };
}

function positive(value: unknown): number {
  if (typeof value !== "number" || !integer(value) || !value) throw Error("Expected positive integer");
  return value;
}

function string(value: unknown): string {
  if (typeof value !== "string") throw Error("Expected text");
  return value;
}

export function saveProjectNote(notes: ProjectNotes, scope: ProjectScope, provenance: string, args: Record<string, unknown>, now: number) {
  const slug = string(args["slug"]);
  requireValid(slug === slug.trim() && !slug.includes("\\") && [...slug].every(char => char.charCodeAt(0) >= 32) &&
    slug.split("/").every(part => !!part && part !== "." && part !== ".."));
  const previous = notes.read(slug, now);
  if (previous) {
    requireValid(previous.subject === args["id"] && previous.assertion.aliases.includes(slug) &&
      previous.revision === args["expectedRevision"]);
  } else {
    requireValid(!Object.hasOwn(args, "id") && !Object.hasOwn(args, "expectedRevision"));
  }
  const id = previous?.subject ?? randomUUID();
  const aliases = previous?.assertion.aliases ?? [slug];
  const title = string(args["title"]);
  const content = string(args["content"]);
  const rationale = string(args["rationale"]).trim();
  const type = "type" in args ? string(args["type"]) : previous?.assertion.type ?? "note";
  const tags = "tags" in args ? args["tags"] : previous?.assertion.tags ?? [];
  if (!Array.isArray(tags) || !tags.every(nonBlank)) throw Error("Expected tags");
  const body = rationale ? content + "\n\n## Rationale\n\n" + rationale : content;
  const textChange = previous && previous.assertion.body && body.startsWith(previous.assertion.body)
    ? { appendTo: previous.revision, body: body.slice(previous.assertion.body.length) }
    : { body };
  const revision = notes.revise({
    subject: id, scope, requestId: randomUUID(), expectedRevision: notes.revision, from: now, until: null,
    assertion: { title, aliases, type, tags, ...textChange, provenance },
  }, now);
  return { id, revision, projectId: scope.project, aliases, title, captured: true, status: "captured" };
}

export function executeProjectOperation(
  notes: ProjectNotes, scope: ProjectScope, runId: string, name: string, args: Record<string, unknown>, now: number,
): unknown {
  const definition = projectOperations.find(tool => tool.name === name);
  if (!definition || !Object.keys(args).every(key => Object.hasOwn(definition.inputSchema.properties, key))) {
    throw Error("Invalid project operation");
  }
  if (name === "project_memory_capture") return saveProjectNote(notes, scope, "run:" + runId, args, now);
  if (name === "project_memory_read") {
    const row = notes.read(string(args["id"]), now);
    if (!row || ("revision" in args && args["revision"] !== row.revision)) throw Error("Note unavailable");
    return { ...summary(row), content: row.assertion.body, provenance: row.assertion.provenance };
  }
  const limit = "limit" in args ? positive(args["limit"]) : name === "project_memory_list" ? 50 : 8;
  if (name === "project_memory_list") {
    const prefix = "prefix" in args ? string(args["prefix"]) : "";
    return notes.list(now).reverse().filter(row => row.assertion.aliases.some(alias => alias.startsWith(prefix)))
      .slice(0, limit).map(summary);
  }
  const query = string(args["query"]);
  requireValid(label(query));
  if (name === "project_memory_search") {
    return notes.search(query, now).slice(0, limit).map(row => ({ ...summary(row), snippet: row.assertion.body.slice(0, 240) }));
  }
  const score = scoreQuery(query);
  return readProjectEvidence(notes).map(({ id, sourceType, title, content }) => ({
    id: createHash("sha256").update(JSON.stringify([scope.store, scope.project, scope.generation, id])).digest("hex"),
    projectId: scope.project, sourceType, title, score: score(content, false), snippet: content.slice(0, 240),
  })).filter(hit => hit.score > 0).sort((a, b) => b.score - a.score).slice(0, limit);
}
