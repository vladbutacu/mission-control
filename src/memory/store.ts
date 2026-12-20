import { getProject, listProjects } from "../core/projects/registry.ts";
import { withEngineeringNotes } from "./project-access.ts";
import { inspectFile, projectFiles } from "./project-identity.ts";
import { readProjectImport } from "./project-import.ts";
import { saveProjectNote } from "./project-operations.ts";
import { NoteConflict, removeProjectNote } from "./project-removal.ts";
import type { ProjectNotes } from "./project-store.ts";
import { rankSearchResults, tokenize } from "./search-utils.ts";

export interface MemoryPageInput {
  slug: string;
  type: string;
  title: string;
  tags?: string[];
  content: string;
  id?: string;
  expectedRevision?: number;
}

export interface MemoryPageSummary {
  id: string;
  revision: number;
  projectId: string;
  slug: string;
  type: string;
  title: string;
  tags: string[];
  updatedAt: string;
  snippet?: string;
}

export interface MemoryPage extends MemoryPageSummary {
  content: string;
}

export interface MemorySearchResult extends MemoryPageSummary {
  score: number;
  snippet: string;
}

export function normalizeSlug(slug: string): string {
  const clean = slug.trim().replace(/\\/g, "/");
  let start = 0, end = clean.length;
  while (start < end && clean[start] === "/") start++;
  while (end > start && clean[end - 1] === "/") end--;
  const normalized = clean.slice(start, end).replace(/[^a-zA-Z0-9/_-]+/g, "-").replace(/-+/g, "-").toLowerCase();
  if (!normalized) throw Error("Memory slug must be a safe relative path.");
  return normalized;
}

type Row = ReturnType<ProjectNotes["list"]>[number];

function summary(row: Row, notes: ProjectNotes): MemoryPageSummary {
  const source = readProjectImport(notes, row.subject);
  const modified = source?.revision === row.revision ? source.updatedAt : row.learnedAt;
  const { aliases, type, title, tags } = row.assertion;
  return { id: row.subject, revision: row.revision, projectId: row.scope.project, slug: aliases[0]!, type, title,
    tags: [...tags], updatedAt: new Date(modified).toISOString() };
}

export function pageFromNote(row: Row, notes: ProjectNotes): MemoryPage {
  return { ...summary(row, notes), content: row.assertion.body };
}

export { NoteConflict };
export class NoteMissing extends Error {}

export function updateProjectPage(root: string, projectId: string, slug: string,
  update: (previous: MemoryPage | undefined) => MemoryPageInput | null) {
  return withEngineeringNotes(root, projectId, (notes, store) => {
    const now = Date.now();
    const previous = notes.read(slug, now);
    const input = update(previous ? pageFromNote(previous, notes) : undefined);
    if (!input) return null;
    const { title, content, type, tags = [] } = input;
    const saved = saveProjectNote(notes, store.scope, "project:" + projectId, {
      slug, title, type, tags, content, rationale: "",
      ...(previous && { id: previous.subject, expectedRevision: previous.revision }),
    }, now);
    return pageFromNote(notes.read(saved.id, now)!, notes);
  });
}

export async function captureMemoryPage(root: string, projectId: string, input: MemoryPageInput): Promise<MemoryPage> {
  const slug = input.id === undefined ? normalizeSlug(input.slug) : input.slug;
  const page = await updateProjectPage(root, projectId, slug, previous => {
    if (previous && !input.id) throw new NoteConflict("Choose another title or change the short name in Note details.");
    if (previous?.id !== input.id || previous?.revision !== input.expectedRevision) throw new NoteConflict();
    return input;
  });
  return page!;
}

async function currentRows<T>(root: string, projectId: string, empty: T, work: (notes: ProjectNotes) => T) {
  if ((await getProject(root, projectId))?.status !== "active") return empty;
  const { identity, pending, database } = projectFiles(root, projectId);
  if (!await inspectFile(identity) && !await inspectFile(pending) && !await inspectFile(database)) return empty;
  return withEngineeringNotes(root, projectId, work);
}

export async function listMemoryPages(root: string, projectId: string): Promise<MemoryPageSummary[]> {
  return currentRows<MemoryPageSummary[]>(root, projectId, [], notes => notes.list(Date.now())
    .map(row => ({ ...summary(row, notes), snippet: row.assertion.body.slice(0, 180) }))
    .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.slug.localeCompare(b.slug)));
}

export async function listAllMemoryPages(root: string): Promise<MemoryPageSummary[]> {
  const projects = await listProjects(root);
  return (await Promise.all(projects.map(project => listMemoryPages(root, project.id)))).flat();
}

export async function getMemoryPage(root: string, projectId: string, slug: string): Promise<MemoryPage> {
  const row = await currentRows(root, projectId, undefined, notes => {
    const current = notes.read(slug, Date.now());
    return current && pageFromNote(current, notes);
  });
  if (!row) throw new NoteMissing("Memory page not found: " + slug);
  return row;
}

export const deleteMemoryPage = removeProjectNote;

export async function searchMemoryPages(root: string, projectId: string, query: string): Promise<MemorySearchResult[]> {
  const terms = tokenize(query);
  if (!terms.length) return [];
  return currentRows<MemorySearchResult[]>(root, projectId, [], notes =>
    rankSearchResults(notes.list(Date.now()).map(row => pageFromNote(row, notes)), terms, {
      getHaystack: page => [page.slug, page.type, page.title, ...page.tags, page.content].join(" "),
      getSnippetSource: page => page.content, mode: "presence", snippetLength: 220,
      sortKey: (a, b) => a.slug.localeCompare(b.slug),
    }).map(({ content: _content, ...hit }) => hit));
}
