import { rename } from "node:fs/promises";
import { withProjectAccess } from "./project-access.ts";
import { projectFiles, saveIdentity } from "./project-identity.ts";
import { withProjectNotes } from "./project-store.ts";

export class NoteConflict extends Error {
  constructor(message = "This project note changed. Open the latest version and try again.") { super(message); }
}

export function removeProjectNote(root: string, projectId: string, slug: string,
  expected?: { id: string; revision: number }): Promise<boolean> {
  const files = projectFiles(root, projectId);
  return withProjectAccess(root, projectId, async (store, project) => {
    const removed = await withProjectNotes(store, async notes => {
      const now = Date.now();
      const row = notes.read(slug, now);
      if (!row) return false;
      if (expected && (expected.id !== row.subject || expected.revision !== row.revision)) throw new NoteConflict();
      notes.erase(row.subject, row.revision, now);
      await saveIdentity(files.pending, project, { ...store, deletionGeneration: store.deletionGeneration + 1 }, notes.version);
      return true;
    });
    if (removed) await rename(files.pending, files.identity);
    return removed;
  });
}
