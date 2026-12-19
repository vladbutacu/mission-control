import { chmod, mkdtemp, readFile, readdir, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { withTransaction, type Transaction } from "../src/core/storage/transactions.ts";
import { migrateContinuations } from "../src/assistant/service/continuations.ts";
import { openSampleHistory } from "../src/assistant/service/sample-history.ts";

const scope = { owner: "owner", account: "calendar", generation: 1 };
const turn = { text: "Synthetic question?", answer: "Synthetic reply." };
const allow = () => true;

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "sample-history-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return root;
}

it("restores a completed exchange after reopening", async () => {
  const root = await fixture();
  const first = await openSampleHistory(root, scope);
  expect(await first.append(0, turn, allow)).toBe(true);
  await first.close();
  await expect(first.read()).rejects.toThrow();
  const resumed = await openSampleHistory(root, scope);
  expect(await resumed.read()).toEqual({ revision: 1, turns: [turn] });
  await resumed.close();
  for (const name of await readdir(root)) {
    const bytes = await readFile(join(root, name));
    expect(bytes.includes(turn.text)).toBe(false);
    expect(bytes.includes(turn.answer)).toBe(false);
  }
});

it("serializes windows and rolls back a revoked write or clear", async () => {
  const root = await fixture();
  const a = await openSampleHistory(root, scope);
  const b = await openSampleHistory(root, scope);
  expect((await Promise.all([a.append(0, turn, allow), b.append(0, turn, allow)])).sort()).toEqual([false, true]);
  let checks = 0;
  expect(await a.append(1, turn, () => ++checks === 1)).toBe(false);
  checks = 0;
  expect(await b.clear(1, () => ++checks === 1)).toBe(false);
  expect(await a.read()).toEqual({ revision: 1, turns: [turn] });
  expect(await b.clear()).toBe(true);
  expect(await a.append(1, turn, allow)).toBe(false);
  expect(await a.read()).toEqual({ revision: 2, turns: [] });
  await a.close();
  await b.close();
});

it("isolates owner, account and generation", async () => {
  const root = await fixture();
  const a = await openSampleHistory(root, scope);
  await a.append(0, turn, allow);
  for (const change of [{ owner: "other" }, { account: "other" }, { generation: 2 }]) {
    const b = await openSampleHistory(root, { ...scope, ...change });
    expect(await b.read()).toEqual({ revision: 0, turns: [] });
    await b.clear();
    await b.close();
  }
  expect(await a.read()).toEqual({ revision: 1, turns: [turn] });
  await a.close();
});

it.each(["history.key", "history.db"])("rejects linked, corrupt and missing %s", async name => {
  const root = await fixture();
  const a = await openSampleHistory(root, scope);
  await a.close();
  const path = join(root, name);
  const original = await readFile(path);
  const copy = join(root, "copy");
  await writeFile(copy, original, { mode: 0o600 });
  await unlink(path);
  await expect(openSampleHistory(root, scope)).rejects.toThrow();
  await symlink(copy, path);
  await expect(openSampleHistory(root, scope)).rejects.toThrow();
  await unlink(path);
  await writeFile(path, "broken", { mode: 0o600 });
  await expect(openSampleHistory(root, scope)).rejects.toThrow();
  expect(await readFile(path, "utf8")).toBe("broken");
});

it("refuses to write after the key disappears", async () => {
  const root = await fixture();
  const a = await openSampleHistory(root, scope);
  const path = join(root, "history.key");
  const original = await readFile(path);
  await unlink(path);
  await expect(a.append(0, turn, allow)).rejects.toThrow();
  await writeFile(path, original, { mode: 0o600 });
  expect(await a.read()).toEqual({ revision: 0, turns: [] });
  await a.close();
});

it("keeps all visible exchanges in order across restarts", async () => {
  const root = await fixture();
  const a = await openSampleHistory(root, scope);
  const turns = Array.from({ length: 32 }, (_, i) => ({ text: "Q " + i, answer: "A " + i }));
  for (const [i, visible] of turns.entries()) {
    const payload = { ...visible, internal: "synthetic-only" };
    expect(await a.append(i, payload, allow)).toBe(true);
  }
  await a.close();
  const b = await openSampleHistory(root, scope);
  expect(await b.read()).toEqual({ revision: 32, turns });
  await b.close();
});

it("recovers a pending erasure on reopen before returning any saved text", async () => {
  const root = await fixture();
  const a = await openSampleHistory(root, scope);
  const other = await openSampleHistory(root, { ...scope, account: "other" });
  await a.append(0, turn, allow);
  await other.append(0, turn, allow);
  const path = join(root, "history.key");
  const original = await readFile(path);
  await unlink(path);
  await expect(a.invalidate("erase")).rejects.toThrow();
  await a.close();
  await writeFile(path, original, { mode: 0o600 });
  const returned = await openSampleHistory(root, scope);
  expect((await returned.read()).turns).toEqual([]);
  expect(await returned.append(1, turn, allow)).toBe(false);
  expect((await other.read()).turns).toEqual([turn]);
  await returned.close();
  await other.close();
});

it("preserves erasure across a read-only directory and a later memory update", async () => {
  const root = await fixture();
  const store = await openSampleHistory(root, scope);
  expect(await store.append(0, turn, allow)).toBe(true);
  await chmod(root, 0o500);
  try {
    await expect(store.invalidate("erase")).rejects.toThrow();
  } finally {
    await chmod(root, 0o700);
    await store.close();
  }
  const recovered = await openSampleHistory(root, scope);
  await recovered.invalidate("memory");
  expect(await recovered.read()).toEqual({ revision: expect.any(Number), turns: [] });
  expect(await recovered.append(1, turn, allow)).toBe(false);
  await recovered.close();
});

it("resolves an interrupted confirmed deletion even without a worker notification", async () => {
  const root = await fixture();
  const store = await openSampleHistory(root, scope);
  expect(await store.append(0, turn, allow)).toBe(true);
  await store.beginErase(allow);
  await expect(store.read()).rejects.toThrow();
  await store.close();
  const reopened = await openSampleHistory(root, scope);
  const state = await reopened.read();
  expect(state.turns).toEqual([]);
  expect(state.earlier).toBeUndefined();
  expect(await reopened.append(1, turn, allow)).toBe(false);
  await reopened.close();
});

it("keeps the conversation when confirmation expires or the worker declines", async () => {
  const root = await fixture();
  const store = await openSampleHistory(root, scope);
  expect(await store.append(0, turn, allow)).toBe(true);
  await expect(store.beginErase(() => false)).rejects.toThrow();
  const finish = await store.beginErase(allow);
  const other = await openSampleHistory(root, scope);
  await expect(other.read()).rejects.toThrow();
  await finish(false);
  expect(await other.read()).toEqual({ revision: 1, turns: [turn] });
  await other.close();
  await store.close();
});

it("adopts earlier and current exchanges exactly once with stable identities and no invented dates", async () => {
  const root = await fixture();
  const store = await openSampleHistory(root, scope);
  await store.append(0, turn, allow);
  await store.invalidate("memory");
  await store.append(2, { ...turn, text: "After correction" }, allow);
  const migrated = await store.chats.read();
  expect(migrated).toMatchObject({ title: "Previous chat", earlier: [turn], turns: [{ text: "After correction" }] });
  expect(migrated.conversations).toHaveLength(1);
  expect(migrated.turns[0]).not.toHaveProperty("sentAt");
  expect(migrated.turns[0]).not.toHaveProperty("answeredAt");
  expect(migrated.turns[0]?.id).not.toBe(migrated.earlier?.[0]?.id);
  await store.close();
  const reopened = await openSampleHistory(root, scope);
  expect(await reopened.chats.read()).toEqual(migrated);
  await reopened.close();
});

it("retries an interrupted upgrade without linking different chats or profiles", async () => {
  const prior = async (tx: Transaction) => {
    await tx.run("CREATE TABLE exchanges(profile TEXT, chat TEXT, revision INTEGER, PRIMARY KEY(profile, revision))");
    await tx.run("INSERT INTO exchanges VALUES ('a','x',1),('a','y',2),('a','x',3),('b','x',3)");
  };
  const store = { path: join(await fixture(), "upgrade"), key: Buffer.alloc(32, 1), create: true, migrations: [prior] };
  await withTransaction(store, async () => {});
  const upgrade = { ...store, migrations: [prior, migrateContinuations] };
  await expect(withTransaction(upgrade, async () => { throw Error("Interrupted"); })).rejects.toThrow("Interrupted");
  const rows = await withTransaction(upgrade, tx =>
    tx.all("SELECT predecessor, chosen FROM exchanges ORDER BY profile, revision"));
  expect(rows).toEqual([null, null, 1, null].map(predecessor => ({ predecessor, chosen: 1 })));
});

it("rolls back a revoked edit and excludes old versions after an access change", async () => {
  const store = await openSampleHistory(await fixture(), scope);
  onTestFinished(() => store.close());
  const chat = await store.chats.read(undefined, "before");
  const saved = { ...turn, id: "original", sentAt: 1, answeredAt: 2 };
  await store.chats.append((await store.chats.begin(chat, saved.text, allow))!, saved, allow);
  const original = await store.chats.read();
  const edit = { ...original, edit: saved.id };
  const revision = { ...saved, id: "revision", text: "Revised" };
  const pending = (await store.chats.begin(edit, revision.text, allow))!;
  let checks = 0;
  await expect(store.chats.append(pending, revision, () => ++checks === 1)).rejects.toThrow("Conversation changed");
  expect(await store.chats.read()).toEqual(original);
  await store.chats.append(pending, revision, allow);
  const after = await store.chats.read(undefined, "after");
  expect(after.contextStart).toBe(1);
  expect(after.turns).toEqual([{ ...revision, editable: false }]);
  expect(await store.chats.edit({ ...after, action: "version", target: saved.id }, allow)).toBeUndefined();
  expect(await store.chats.begin({ ...after, edit: revision.id }, saved.text, allow)).toBeUndefined();
});

it("isolates two installations sharing a history directory and identical account settings", async () => {
  const directory = await fixture();
  const first = await fixture();
  const second = await fixture();
  const a = await openSampleHistory(directory, scope, first);
  await a.append(0, turn, allow);
  await a.close();
  const b = await openSampleHistory(directory, scope, second);
  expect((await b.read()).turns).toEqual([]);
  await b.close();
  const resumed = await openSampleHistory(directory, scope, first);
  expect((await resumed.read()).turns).toEqual([turn]);
  await resumed.close();
});

it("allows only matching legacy access with unique provenance to claim an existing profile", async () => {
  const directory = await fixture();
  const first = await fixture();
  const second = await fixture();
  const old = await openSampleHistory(directory, scope);
  const { revision } = await old.read("grant");
  await old.append(revision, turn, allow);
  await old.close();
  const other = await openSampleHistory(directory, scope, second, "other-grant");
  expect((await other.read()).turns).toEqual([]);
  await other.close();
  const resumed = await openSampleHistory(directory, scope, first, "grant");
  expect((await resumed.read()).turns).toEqual([turn]);
  await resumed.close();
  const again = await openSampleHistory(directory, scope, first, "replacement");
  expect((await again.read()).turns).toEqual([turn]);
  await again.close();
});
