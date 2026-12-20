import { withProjectEvidence } from "./project-access.ts";
import type { Evidence } from "./project-evidence.ts";
import { rankSearchResults, tokenize } from "./search-utils.ts";
import { pageFromNote, type MemoryPage } from "./store.ts";

type SearchDocument =
  | (MemoryPage & { sourceType: "memory" })
  | (Evidence & { projectId: string });

export type MemoryIndexDocument =
  | (Omit<MemoryPage, "content"> & { sourceType: "memory"; content?: never })
  | (Evidence & { projectId: string });

export type MemoryIndexSourceType = MemoryIndexDocument["sourceType"];

export interface MemoryIndex {
  generatedAt: string;
  documents: MemoryIndexDocument[];
}

const INDEX_SOURCE_LABELS: Record<MemoryIndexSourceType, string> = {
  memory: "project note",
  task: "task",
  proposal: "proposal",
  run: "run",
  "run-artifact": "run artifact"
};

/** Human-readable breakdown of indexed document counts for autonomy summaries. */
export function summarizeMemoryIndex(index: MemoryIndex): string {
  const counts = new Map<MemoryIndexSourceType, number>();
  for (const document of index.documents) {
    counts.set(document.sourceType, (counts.get(document.sourceType) ?? 0) + 1);
  }

  const parts: string[] = [];
  for (const [sourceType, count] of counts) {
    const label = INDEX_SOURCE_LABELS[sourceType];
    parts.push(`${count} ${label}${count === 1 ? "" : "s"}`);
  }

  const breakdown = parts.length ? parts.join(", ") : "no documents";
  return `${breakdown} (${index.documents.length} searchable document${index.documents.length === 1 ? "" : "s"})`;
}

type SearchHit<T> = T extends MemoryIndexDocument ? Omit<T, "content"> & { score: number; snippet: string } : never;
export type MemoryIndexSearchResult = SearchHit<MemoryIndexDocument>;

export async function buildMemoryIndex(
  root: string,
  projectId: string,
  options: { targetPaths?: string[] } = {}
): Promise<MemoryIndex> {
  if (options.targetPaths?.length) throw Error("Only project evidence can be indexed.");
  const documents = (await currentDocuments(root, projectId)).map((document) => {
    if (document.sourceType !== "memory") return document;
    const { content: _content, ...summary } = document;
    return summary;
  });
  return { generatedAt: new Date().toISOString(), documents };
}

const pendingReads = new Map<string, Promise<SearchDocument[]>>();

function currentDocuments(root: string, projectId: string): Promise<SearchDocument[]> {
  const key = JSON.stringify([root, projectId]);
  const pending = pendingReads.get(key);
  if (pending) return pending.then(documents => structuredClone(documents));
  const read = withProjectEvidence(root, projectId, (notes, evidence) => {
    const now = Date.now();
    return [
      ...notes.list(now).map(row => ({ ...pageFromNote(row, notes), sourceType: "memory" as const })),
      ...evidence.map(doc => ({ ...doc, projectId }))
    ];
  });
  pendingReads.set(key, read);
  // Only join requests queued before the first read can observe project state.
  queueMicrotask(() => pendingReads.delete(key));
  return read;
}

function searchKey(document: SearchDocument): string {
  return document.sourceType === "memory" ? document.slug : document.id;
}

export async function searchMemoryIndex(
  root: string,
  projectId: string,
  query: string
): Promise<MemoryIndexSearchResult[]> {
  const terms = tokenize(query);
  const documents = await currentDocuments(root, projectId);
  if (!terms.length) return [];
  return rankSearchResults(documents, terms, {
    getHaystack: (document) => {
      const metadata = document.sourceType === "memory" ? document.type : "";
      return [document.title, searchKey(document), metadata, ...document.tags, document.content].join(" ");
    },
    getSnippetSource: (document) => document.content,
    mode: "occurrences",
    sortKey: (a, b) => searchKey(a).localeCompare(searchKey(b))
  }).map(({ content: _content, ...hit }) => hit);
}
