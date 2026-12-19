import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { withTransaction, type Transaction } from "../../core/storage/transactions.ts";
import { privateDatabase } from "../service/private-database.ts";
import { summary, type Profile } from "./settings-profiles.ts";

async function schema(tx: Transaction) {
  await tx.run("CREATE TABLE settings(scope TEXT PRIMARY KEY, profile TEXT NOT NULL) STRICT");
}

export function settingsStore(directory: string, root: string, path?: string) {
  const folder = join(directory, "settings");
  const scope = createHash("sha256").update(JSON.stringify([root, path])).digest("hex");
  async function access<T>(work: (tx: Transaction) => Promise<T>) {
    const { store, check } = await privateDatabase(folder, root, "settings", [schema]);
    try {
      if (!store.create) await check();
      return await withTransaction(store, work);
    } finally { store.key.fill(0); }
  }
  async function read(tx: Transaction) {
    const [row] = await tx.all<{ profile: string }>("SELECT profile FROM settings WHERE scope=?", [scope]);
    return row?.profile;
  }
  async function write(tx: Transaction, value?: string) {
    if (value === undefined) await tx.run("DELETE FROM settings WHERE scope=?", [scope]);
    else await tx.run("INSERT OR REPLACE INTO settings VALUES (?,?)", [scope, value]);
  }
  return {
    async read() {
      const exists = await lstat(folder).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
      if (!exists) return;
      const value = await access(read);
      return value === undefined ? undefined : JSON.parse(value) as unknown;
    },
    async save(profile: Profile) {
      const { credential, ...fields } = summary(profile);
      const apiKey = credential && profile.source === "endpoint" ? profile.config.inference.apiKey : undefined;
      const value = profile.source === "configured" ? undefined : JSON.stringify({ ...fields, apiKey });
      const previous = await access(async tx => {
        const original = await read(tx);
        await write(tx, value);
        return original;
      });
      return () => access(tx => write(tx, previous));
    },
  };
}
