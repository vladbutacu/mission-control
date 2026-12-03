import type { SearchHit } from "../workers/engine-protocol.ts";

/**
 * Items for the engine's hits. The engine orders by score and then id; the palette breaks score
 * ties by label with `localeCompare`, which needs the browser's ICU data and so stays here.
 */
export function rankHits<T extends { label: string }>(items: readonly T[], hits: readonly SearchHit[]): T[] {
  return hits
    .map((hit) => ({ item: items[hit.id], score: hit.score }))
    .filter((entry): entry is { item: T; score: number } => entry.item !== undefined)
    .sort((a, b) => b.score - a.score || a.item.label.localeCompare(b.item.label))
    .map((entry) => entry.item);
}
