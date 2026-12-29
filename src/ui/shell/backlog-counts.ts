import type { AssignmentGroup } from "../../shared/source-assignment.ts";
import { api } from "@ui/data/api.js";

type Counts = { projects: Record<string, number>; unassigned: number; partial?: boolean; groups?: AssignmentGroup[] };
let counts: Counts | null = null;
let loading = false;
let pending = false;
let unavailable = false;
export const importsUnavailable = () => unavailable;

export function backlogCounts(): Counts | null {
  return counts;
}

function validCounts(value: Counts | null): Counts | null {
  const valid = (count: number) => Number.isSafeInteger(count) && count >= 0;
  if (!value || !valid(value.unassigned) || !value.projects ||
      typeof value.projects !== "object" || Array.isArray(value.projects)) return null;
  if (value.groups !== undefined && !Array.isArray(value.groups)) return null;
  return Object.values(value.projects).every(valid) ? value : null;
}

export async function refreshBacklogCounts(): Promise<void> {
  if (loading) {
    pending = true;
    return;
  }
  loading = true;
  try {
    do {
      pending = false;
      const next = await api<Counts>("/api/projects/backlog/counts", {
        cache: "no-store", signal: AbortSignal.timeout(15000)
      }).then(validCounts).catch(() => null);
      if (!pending && (unavailable !== (next === null) || JSON.stringify(next) !== JSON.stringify(counts))) {
        unavailable = next === null;
        counts = next;
        document.dispatchEvent(new Event("harness:backlog-counts"));
      }
    } while (pending);
  } finally {
    loading = false;
  }
}
