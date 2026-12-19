import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import { privateDatabase, privateEntry } from "./private-database.ts";
import { withTransaction, type Transaction } from "../../core/storage/transactions.ts";
import type { MemoryScope } from "../memory-revisions.ts";
import { fingerprint, identity } from "./memory/keys.ts";

import { migrateContinuations } from "./continuations.ts";
import { conversations, migrateActivity, migrateConversations, migrateMemoryReferences, migrateRequests } from "./conversations.ts";

type Turn = { text: string; answer: string };
type Allowed = () => boolean;

export type SampleHistory = {
  chats: ReturnType<typeof conversations>;
  matches(scope: MemoryScope): boolean;
  read(access?: string): Promise<{ revision: number; turns: Turn[]; earlier?: Turn[]; contextStart?: number }>;
  append(revision: number, turn: Turn, allowed: Allowed): Promise<boolean>;
  clear(revision?: number, allowed?: Allowed): Promise<boolean>;
  beginErase(allowed: Allowed): Promise<(committed: boolean) => Promise<void>>;
  invalidate(reason: "erase" | "memory"): Promise<void>;
  close(): Promise<void>;
};

async function migrate(tx: Transaction) {
  await tx.run(`CREATE TABLE profiles (
    profile TEXT PRIMARY KEY, revision INTEGER NOT NULL, earlier INTEGER NOT NULL DEFAULT 0,
    applied INTEGER NOT NULL DEFAULT 0, erasing TEXT) STRICT`);
  await tx.run(`CREATE TABLE exchanges (
    profile TEXT REFERENCES profiles(profile), revision INTEGER, text TEXT NOT NULL, answer TEXT NOT NULL,
    PRIMARY KEY (profile, revision)) STRICT`);
}

async function bindAccess(tx: Transaction) {
  await tx.run("ALTER TABLE profiles ADD COLUMN access TEXT");
  await tx.run("ALTER TABLE profiles ADD COLUMN accessAt INTEGER NOT NULL DEFAULT 0");
}

const active = new Set<string>();

function inProgress(id: string) {
  const pid = Number(id.split("/")[0]);
  if (!Number.isSafeInteger(pid) || pid <= 0) throw Error("Invalid sample deletion");
  if (pid === process.pid) return active.has(id);
  try { process.kill(pid, 0); return true; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

async function erase(tx: Transaction, profile: string) {
  await tx.run("DELETE FROM exchanges WHERE profile=?", [profile]);
  await tx.run("DELETE FROM chats WHERE profile=?", [profile]);
  await tx.run("UPDATE profiles SET selected=NULL, erasing=NULL, earlier=0, revision=revision+1 WHERE profile=?", [profile]);
}

// Reserve the journal while storage is healthy. Each byte records a change even when
// the database is unavailable or the directory no longer allows new files.
async function recover(tx: Transaction, profile: string, file: FileHandle, name: string) {
  const info = await file.stat();
  privateEntry(info);
  const named = await lstat(name);
  if (info.ino !== named.ino || info.dev !== named.dev) throw Error("Sample journal changed");
  const [row] = await tx.all<{ applied: number; erasing: string | null }>(
    "SELECT applied, erasing FROM profiles WHERE profile=?", [profile]);
  if (!row || !Number.isSafeInteger(row.applied) || row.applied < 0 || info.size < row.applied) {
    throw Error("Incomplete sample journal");
  }
  if (row.erasing && !inProgress(row.erasing)) {
    await erase(tx, profile);
    row.erasing = null;
  }
  if (info.size === row.applied) return row.erasing;
  const bytes = Buffer.alloc(info.size - row.applied);
  const { bytesRead } = await file.read(bytes, 0, bytes.length, row.applied);
  if (bytesRead !== bytes.length || !/^[EM]+$/.test(bytes.toString("utf8"))) throw Error("Invalid sample journal");
  if (bytes.includes("E")) {
    await erase(tx, profile);
    row.erasing = null;
  } else {
    await tx.run("UPDATE profiles SET earlier=revision, revision=revision+1 WHERE profile=?", [profile]);
    await tx.run("UPDATE chats SET revision=(SELECT revision FROM profiles WHERE profile=?) WHERE profile=?", [profile, profile]);
  }
  await tx.run("UPDATE profiles SET applied=? WHERE profile=?", [info.size, profile]);
  return row.erasing;
}

async function bindInstallation(tx: Transaction) {
  await tx.run("ALTER TABLE profiles ADD COLUMN installation TEXT");
}

export async function openSampleHistory(root: string, scope: MemoryScope, stateRoot?: string,
  legacyAccess?: string): Promise<SampleHistory> {
  const installation = stateRoot && createHash("sha256").update(stateRoot).digest("hex");
  const original = identity(scope);
  const { store, folder, check } = await privateDatabase(root, stateRoot, "history", [migrate, bindAccess,
    migrateConversations, migrateContinuations, migrateRequests, migrateActivity, migrateMemoryReferences, bindInstallation]);
  const { key } = store;
  let profile = JSON.stringify([installation, original]);
  let name: string;
  let file: FileHandle | undefined;
  let closed = false;
  try {
    await withTransaction(store, async tx => {
      // Preserve the original journal only for an unambiguous owner with matching account grants.
      const [old] = await tx.all<{ installation: string | null; access: string | null }>(
        "SELECT installation, access FROM profiles WHERE profile=?", [original]);
      if (!installation && !old?.installation || installation && old?.installation === installation) {
        profile = original;
      } else if (installation && legacyAccess && old?.access === legacyAccess && !old.installation &&
          await tx.run(`UPDATE profiles SET installation=? WHERE profile=? AND installation IS NULL
            AND NOT EXISTS(SELECT 1 FROM profiles WHERE profile=?)`, [installation, original, profile])) {
        profile = original;
      }
      name = join(folder, ".changes-" + fingerprint(key, "sample-chat", profile));
      const created = await tx.run(
        "INSERT INTO profiles(profile,revision) VALUES (?, 0) ON CONFLICT(profile) DO NOTHING", [profile]);
      const flags = constants.O_APPEND | constants.O_RDWR | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      file = await open(name, flags | (created ? constants.O_CREAT : 0), 0o600);
      await recover(tx, profile, file, name);
    });
    store.create = false;
  } catch (error) {
    await file?.close();
    key.fill(0);
    throw error;
  }
  const changes = file!;
  const reservations = new Set<string>();

  async function transaction<T>(work: (tx: Transaction) => Promise<T>, resolving?: string): Promise<T> {
    if (closed) throw Error("Sample history closed");
    await check();
    if (closed) throw Error("Sample history closed");
    return withTransaction(store, async tx => {
      const pending = await recover(tx, profile, changes, name);
      if (pending && pending !== resolving) throw Error("Chat deletion in progress");
      return work(tx);
    });
  }

  async function revision(tx: Transaction) {
    const [row] = await tx.all<{ revision: number }>("SELECT revision FROM profiles WHERE profile = ?", [profile]);
    if (!row || !Number.isSafeInteger(row.revision)) throw Error("Invalid sample revision");
    return row.revision;
  }

  async function change(expected: number | undefined, allowed: Allowed, turn?: Turn) {
    const revoked = Error("Sample history change revoked");
    try {
      return await transaction(async tx => {
        const current = await revision(tx);
        if ((expected !== undefined && current !== expected) || !allowed()) return false;
        const next = current + 1;
        if (!Number.isSafeInteger(next)) throw Error("Sample revision exhausted");
        await tx.run("UPDATE profiles SET revision = ? WHERE profile = ?", [next, profile]);
        if (turn) {
          await tx.run("INSERT INTO exchanges(profile,revision,text,answer) VALUES (?, ?, ?, ?)", [profile, next, turn.text, turn.answer]);
        } else {
          await tx.run("DELETE FROM chats WHERE profile = ?", [profile]);
          await tx.run("DELETE FROM exchanges WHERE profile = ?", [profile]);
        }
        if (closed || !allowed()) throw revoked;
        return true;
      });
    } catch (error) {
      if (error === revoked) return false;
      throw error;
    }
  }

  return {
    chats: conversations(profile, transaction),
    matches: candidate => !closed && identity(candidate) === original,
    read: access => transaction(async tx => {
      if (access) {
        await tx.run(`UPDATE profiles SET accessAt=revision, revision=revision+(revision>0), access=?
          WHERE profile=? AND access IS NOT ?`, [access, profile, access]);
      }
      const rows = await tx.all<Turn & { prior: number; excluded: number }>(`SELECT text, answer,
        e.revision <= p.earlier AS prior, e.revision <= p.accessAt AS excluded
        FROM exchanges e JOIN profiles p USING(profile) WHERE e.profile=? AND e.activity=0 ORDER BY e.revision`, [profile]);
      const earlier: Turn[] = [], turns: Turn[] = [];
      let contextStart = 0;
      for (const { text, answer, prior, excluded } of rows) {
        (prior ? earlier : turns).push({ text, answer });
        if (!prior && excluded) contextStart++;
      }
      return { revision: await revision(tx), turns, ...(earlier.length && { earlier }), ...(contextStart && { contextStart }) };
    }),
    append: (expected, turn, allowed) => change(expected, allowed, { text: turn.text, answer: turn.answer }),
    clear: (expected, allowed = () => true) => change(expected, allowed),
    async beginErase(allowed) {
      const id = process.pid + "/" + randomUUID();
      active.add(id);
      reservations.add(id);
      function release() {
        active.delete(id);
        reservations.delete(id);
      }
      try {
        await transaction(async tx => {
          if (!allowed()) throw Error("Review expired");
          await tx.run("UPDATE profiles SET erasing=? WHERE profile=?", [id, profile]);
          if (closed || !allowed()) throw Error("Review expired");
        });
      } catch (error) {
        release();
        throw error;
      }
      return async committed => {
        try {
          await transaction(async tx => {
            const changed = await tx.run("UPDATE profiles SET erasing=NULL WHERE profile=? AND erasing=?", [profile, id]);
            if (changed && committed) await erase(tx, profile);
          }, id);
        } finally { release(); }
      };
    },
    async invalidate(reason) {
      if (closed) throw Error("Sample history closed");
      const { bytesWritten } = await changes.write(reason === "erase" ? "E" : "M");
      if (bytesWritten !== 1) throw Error("Sample change unavailable");
      await changes.sync();
      await transaction(async () => {});
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const id of reservations) active.delete(id);
      key.fill(0);
      await changes.close();
    },
  };
}
