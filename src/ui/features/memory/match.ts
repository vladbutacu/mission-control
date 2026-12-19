import type { MemoryPage } from "@ui/app/types.js";

export type Note = MemoryPage & { slug: string; revision: number };

export function isMemoryPage(page: MemoryPage): page is Note {
  return (page.sourceType === undefined || page.sourceType === "memory")
    && typeof page.projectId === "string" && !!page.projectId
    && typeof page.id === "string" && !!page.id
    && typeof page.slug === "string" && !!page.slug
    && typeof page.revision === "number" && Number.isSafeInteger(page.revision) && page.revision > 0;
}

export function sameNote(page: MemoryPage, note?: Note): page is Note {
  return !!note && isMemoryPage(page) && page.projectId === note.projectId
    && page.id === note.id && page.slug === note.slug && page.revision === note.revision;
}

export function noteUrl(note: Note): string {
  const params = new URLSearchParams({ projectId: note.projectId, id: note.id, revision: String(note.revision) });
  return `/api/memory/pages/${encodeURIComponent(note.slug)}?${params}`;
}
