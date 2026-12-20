import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { privateDatabase } from "../src/assistant/service/private-database.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";

it.each([false, true])("resumes a staged key before or after database creation (%s) and refuses subsequent loss", async created => {
  const root = await mkdtemp(join(tmpdir(), "mc-first-init-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const key = randomBytes(32);
  const path = join(root, "history.db");
  const migrations = [async () => {}];
  await writeFile(join(root, "history.key.pending"), key, { mode: 0o600 });
  if (created) await withTransaction({ path, key, create: true, migrations }, async () => {});
  const open = () => privateDatabase(root, undefined, "history", migrations);
  const { store } = await open();
  expect(store.key.equals(key)).toBe(true);
  await withTransaction(store, async () => {});
  expect(await readFile(join(root, "history.key"))).toEqual(key);
  await rm(path);
  await expect(open()).rejects.toThrow("Incomplete sample history");
});

it("serializes concurrent first opens and publishes a single verified key", async () => {
  const root = await mkdtemp(join(tmpdir(), "mc-first-init-"));
  onTestFinished(() => rm(root, { force: true, recursive: true }));
  const open = () => privateDatabase(root, undefined, "history", [async () => {}]);
  const [a, b] = await Promise.all([open(), open()]);
  expect(a.store.key).toEqual(b.store.key);
  await a.check();
  await b.check();
});
