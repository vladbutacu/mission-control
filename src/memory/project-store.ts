import { createHash } from "node:crypto";
import { link, lstat, mkdtemp, rmdir, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { withTransaction, type Transaction } from "../core/storage/transactions.ts";
import { integer, label, requireValid } from "./engine.ts";
import { createNotes, listNotes, readNote, reviseNote, searchNotes, type NoteEvent, type NoteState, type ProjectScope } from "./notes.ts";

export interface ProjectStore {
  path: string;
  key: Buffer;
  scope: ProjectScope;
  deletionGeneration: number;
  create: boolean;
}

interface Snapshot {
  id: number;
  location: string;
  stage: string;
  fence: number;
  records: string;
  metadata: string;
}

// The shared transaction store publishes before its first migration. Keep that
// file private until its project identity has committed and the handle is closed.
async function publish(store: ProjectStore, initial: NoteState) {
  const dir = await mkdtemp(store.path + ".stage-");
  const path = join(dir, "project.db");
  try {
    async function initialize(tx: Transaction) {
      await tx.run(`CREATE TABLE project_notes (
        id INTEGER PRIMARY KEY CHECK(id=1), location TEXT NOT NULL, stage TEXT NOT NULL, fence INTEGER NOT NULL,
        records TEXT NOT NULL, metadata TEXT NOT NULL) STRICT`);
      await tx.run("INSERT INTO project_notes VALUES (1, ?, ?, ?, ?, '[]')",
        [store.path, dir.slice(store.path.length), store.deletionGeneration, JSON.stringify(initial)]);
    }
    await withTransaction({ path, key: store.key, create: true, migrations: [initialize] }, async () => undefined);
    await link(path, store.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
  } finally {
    await removeStage(dir);
  }
}

function ignoreMissing(error: NodeJS.ErrnoException) {
  if (error.code !== "ENOENT") throw error;
}

async function removeStage(dir: string) {
  await unlink(join(dir, "project.db")).catch(ignoreMissing);
  await rmdir(dir).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY") ignoreMissing(error);
  });
}

// A crash after link() leaves a second name for the live database. Never scan
// neighboring stages: the committed header names only the winning creator.
async function recoverStage({ location, stage }: Snapshot) {
  requireValid(typeof stage === "string" && /^\.stage-[a-zA-Z0-9]{6}$/.test(stage));
  const live = await lstat(location, { bigint: true });
  if (live.nlink === 1n) return;
  const dir = location + stage;
  const folder = await lstat(dir).catch(ignoreMissing);
  if (!folder || !folder.isDirectory()) return;
  const staged = await lstat(join(dir, "project.db"), { bigint: true }).catch(ignoreMissing);
  if (staged && staged.isFile() && staged.dev === live.dev && staged.ino === live.ino) {
    await removeStage(dir);
  }
}

async function rejectUnbound() {
  throw Error("Uninitialized project store");
}

export interface ProjectNotes {
  readonly revision: number;
  readonly version: string;
  list(now: number): ReturnType<typeof listNotes>;
  read(id: string, now: number, revision?: number): ReturnType<typeof readNote>;
  search(query: string, now: number): ReturnType<typeof searchNotes>;
  initialize(events: NoteEvent[], now: number): void;
  revise(event: NoteEvent, now: number): number;
  getMetadata(key: string): string | undefined;
  setMetadata(key: string, value: string): void;
  erase(id: string, revision: number, now: number): void;
  advanceDeletionGeneration(next: number): void;
}

function decode(row: Snapshot, scope: ProjectScope) {
  const state: NoteState = JSON.parse(row.records);
  listNotes(state, scope, 0);
  const entries = JSON.parse(row.metadata);
  requireValid(Array.isArray(entries));
  const metadata = new Map<string, string>();
  for (const pair of entries) {
    requireValid(Array.isArray(pair) && pair.length === 2 && label(pair[0]) &&
      typeof pair[1] === "string" && !metadata.has(pair[0]));
    metadata.set(pair[0], pair[1]);
  }
  return { state, metadata };
}

function versionOf(records: string) {
  return createHash("sha256").update(records).digest("hex");
}

// Only the unpublished restore copy may change location. The old location and
// deletion generation come from the enrolled source, never from the archive.
export async function bindRestoredNotes(staged: string, source: ProjectStore, destination: string, version?: string) {
  requireValid(staged !== source.path && staged !== destination && destination !== source.path);
  const current = await lstat(source.path).catch(ignoreMissing);
  const records = current && await withTransaction({ path: source.path, key: source.key, create: false,
    migrations: [rejectUnbound] }, async tx => (await readSnapshot(tx, source.path, source.deletionGeneration)).records);
  return withTransaction({ path: staged, key: source.key, create: false, migrations: [rejectUnbound] }, async tx => {
    const row = await readSnapshot(tx, source.path, source.deletionGeneration);
    const { metadata } = decode(row, source.scope);
    const archived = versionOf(row.records);
    if (records === undefined ? !version || version !== archived : records !== row.records) {
      throw Error("Project notes changed since this backup.");
    }
    metadata.delete("project-evidence");
    metadata.delete("project-evidence-at");
    await tx.run("UPDATE project_notes SET location=?, metadata=? WHERE id=1",
      [destination, JSON.stringify([...metadata])]);
    return archived;
  });
}

// The prepared file is bound to the final path. Open it with the saved enrollment
// before retiring the previous writer, while the original is still usable.
export async function verifyPreparedNotes(store: ProjectStore, destination: string, version: string) {
  await withTransaction({ path: store.path, key: store.key, create: false, migrations: [rejectUnbound] }, async tx => {
    const row = await readSnapshot(tx, destination, store.deletionGeneration);
    decode(row, store.scope);
    if (versionOf(row.records) !== version) throw Error("Prepared project notes changed.");
  });
}

async function readSnapshot(tx: Transaction, path: string, fence: number): Promise<Snapshot> {
  const rows = await tx.all<Snapshot>("SELECT * FROM project_notes");
  const [row] = rows;
  if (rows.length !== 1 || !row || row.id !== 1 || row.location !== path || row.fence !== fence) {
    throw Error("Incompatible project store");
  }
  return row;
}

async function edit<T>(tx: Transaction, row: Snapshot, scope: ProjectScope, work: (notes: ProjectNotes) => T | Promise<T>) {
  const decoded = decode(row, scope);
  let state = decoded.state;
  const { metadata } = decoded;
  await recoverStage(row);
  let fence = row.fence;
  let active = true;
  function current() {
    if (!active) throw Error("Project transaction closed");
    return state;
  }
  function visible(row: { subject: string }) {
    return !metadata.has("removed:" + row.subject);
  }
  let result: T;
  try {
    result = await work({
      get revision() { return current().revisions.length; },
      get version() { return versionOf(JSON.stringify(current())); },
      list: now => listNotes(current(), scope, now).filter(visible),
      read(id, now, revision) {
        const row = readNote(current(), scope, id, now, revision);
        return row && visible(row) ? row : undefined;
      },
      search: (query, now) => searchNotes(current(), scope, query, now).filter(visible),
      erase(id, revision, now) {
        const row = readNote(current(), scope, id, now);
        requireValid(!!row && visible(row) && row.subject === id && row.revision === revision);
        // Keep global revision numbers stable while dropping every version and imported source of this note.
        const assertion = { title: id, aliases: [id], type: "removed", tags: [], body: "", provenance: "removed" };
        state = { ...state, revisions: state.revisions.map(event =>
          event.subject === id ? { ...event, assertion } : event) };
        metadata.set("removed:" + id, String(revision));
        metadata.delete("import:" + id);
        const imports = metadata.get("project-import");
        if (imports) metadata.set("project-import", JSON.stringify(JSON.parse(imports)
          .filter((entry: { id: string }) => entry.id !== id)));
        listNotes(state, scope, now);
        fence++;
      },
      initialize(events, now) {
        requireValid(!current().revisions.length && !state.noOps.length && events.every(visible));
        const revisions = structuredClone(events).map((event, i) => ({ ...event, revision: i + 1, learnedAt: now }));
        const initial = { ...state, revisions };
        listNotes(initial, scope, now);
        state = initial;
      },
      revise(event, now) {
        requireValid(visible(event));
        state = reviseNote(current(), scope, event, now);
        return event.expectedRevision + 1;
      },
      getMetadata(key) {
        current();
        requireValid(label(key));
        return metadata.get(key);
      },
      setMetadata(key, value) {
        current();
        requireValid(label(key) && typeof value === "string");
        metadata.set(key, value);
      },
      advanceDeletionGeneration(next) {
        current();
        requireValid(integer(next) && next > fence);
        fence = next;
      },
    });
  } finally {
    active = false;
  }
  const records = JSON.stringify(state);
  const serialized = JSON.stringify([...metadata]);
  if (records !== row.records || serialized !== row.metadata || fence !== row.fence) {
    const changed = await tx.run("UPDATE project_notes SET records=?, metadata=?, fence=? WHERE id=1",
      [records, serialized, fence]);
    requireValid(changed === 1);
  }
  return result;
}

export async function withProjectNotes<T>(config: ProjectStore, work: (notes: ProjectNotes) => T | Promise<T>): Promise<T> {
  const initial = createNotes(config.scope);
  const { path, create, deletionGeneration } = config;
  requireValid(isAbsolute(path) && resolve(path) === path && !path.includes("\0") &&
    typeof create === "boolean" && integer(deletionGeneration) &&
    Buffer.isBuffer(config.key) && config.key.length === 32);
  const key = Buffer.from(config.key);
  const scope = initial.scope;
  if (create) {
    await lstat(path).catch(async (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      await publish({ path, key, create, deletionGeneration, scope }, initial);
    });
  }
  return withTransaction({ path, key, create: false, migrations: [rejectUnbound] }, async tx => {
    const row = await readSnapshot(tx, path, deletionGeneration);
    return edit(tx, row, scope, work);
  });
}
