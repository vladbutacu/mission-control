import { upgradeCalendar } from "../src/assistant/service/google-sync.ts";
import { randomBytes } from "node:crypto";
import { setImmediate as tick } from "node:timers/promises";
import { createReader, simulatedGoogle, type GoogleRequest } from "../src/assistant/service/google.ts";
import { expect, it, onTestFinished, vi } from "vitest";
import { fixture, scope } from "./helpers/assistant-memory-storage.ts";
import { googleStore } from "../src/assistant/service/google-store.ts";
import { identity, fingerprint } from "../src/assistant/service/memory/keys.ts";
import { join } from "node:path";
import { lifecycle } from "../src/assistant/service/lifecycle.ts";
import { openMemory } from "../src/assistant/service/memory/store.ts";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { startAdvisoryService } from "../src/assistant/service/supervisor.ts";
import { withTransaction } from "../src/core/storage/transactions.ts";

const mac = it.runIf(process.platform === "darwin");
const mail = { scope, epoch: 1, operation: "messages.list", resource: "mailbox", deadlineMs: 1000 } as const;

async function setup() {
  const { options } = await fixture();
  return async (create: boolean) => {
    const worker = await startAdvisoryService({ ...options, create, syntheticGoogle: true });
    onTestFinished(() => worker.stop());
    return worker;
  };
}

mac("allows only the confirmed source in the opted-in worker", async () => {
  const launch = await setup();
  const worker = await launch(true);
  expect(await worker.changeSource({ scope, epoch: 0, action: "gmail" })).toMatchObject({
    epoch: 1, google: { gmail: true, calendar: null, reauthorize: false },
  });
  const signal = new AbortController().signal;
  expect(await worker.readGoogle({ ...mail, operation: "events.list", resource: "primary" }, signal))
    .toEqual({ state: "blocked", reason: "denied" });
  expect(await worker.readGoogle(mail, signal)).toMatchObject({ state: "complete", operation: "messages.list", resource: "mailbox" });
});


const both = { gmail: true, calendar: "family", reauthorize: false } as const;
const calendar = { ...mail, operation: "events.list", resource: "family" } as const;
const signal = new AbortController().signal;
const subject = "personal-example";
const provider = simulatedGoogle(subject);

it("refuses surplus, missing, duplicate, foreign and unrequested grants before transport", async () => {
  const grant = (await provider.acquire(["gmail.readonly", "calendar.events.readonly"], signal))!;
  for (const response of [null, { ...grant, iss: "other" }, { ...grant, sub: "wrong" },
    { ...grant, scopes: ["gmail.readonly"] }, { ...grant, scopes: [...grant.scopes, "drive"] },
    { ...grant, scopes: ["gmail.readonly", "gmail.readonly"] }]) {
    const read = vi.fn(provider.read);
    const reader = createReader(subject, { ...provider, read, acquire: async () => response });
    expect(await reader.authorize(both, signal)).toBe(false);
    expect(await reader.read(mail, both, null, signal)).toMatchObject({ state: "blocked" });
    expect(read).not.toHaveBeenCalled();
  }
  const reader = createReader(subject, { ...provider, acquire: async () => grant });
  expect(await reader.authorize({ ...both, gmail: false }, signal)).toBe(false);
});

it("serializes concurrent refreshes and refuses writes, URLs and extra fields before dispatch", async () => {
  const read = vi.fn(provider.read);
  const refresh = vi.fn(provider.refresh);
  const reader = createReader(subject, { ...provider, read, refresh });
  expect(await reader.authorize(both, signal)).toBe(true);
  for (const mutation of [{ operation: "messages.send" }, { operation: "events.insert" }, { method: "POST" },
    { url: "https://example.invalid" }, { resource: "sent" }, { resource: "primary" }, { deadlineMs: 0 }]) {
    expect(await reader.read({ ...mail, ...mutation } as GoogleRequest, both, null, signal)).toMatchObject({ state: "blocked" });
  }
  expect(read).not.toHaveBeenCalled();
  const result = await Promise.all([mail, calendar].map(input => reader.read(input, both, null, signal)));
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(refresh.mock.calls[0]?.[0]).toEqual(["gmail.readonly", "calendar.events.readonly"]);
  expect(read.mock.calls.map(args => args.slice(0, 2))).toEqual([["messages.list", "mailbox"], ["events.list", "family"]]);
  expect(result.map(item => item.state)).toEqual(["complete", "complete"]);
});

it("fences both sources on token loss, even with a late result after reauthorization", async () => {
  let release!: () => void;
  const delayed = new Promise<void>(resolve => { release = resolve; });
  let start!: () => void;
  const running = new Promise<void>(resolve => { start = resolve; });
  const reader = createReader(subject, { ...provider, async read(...args) {
    if (args[0] === "events.list") return null;
    start();
    await delayed;
    return provider.read(...args);
  } });
  expect(await reader.authorize(both, signal)).toBe(true);
  const pending = reader.read(mail, both, null, signal);
  await running;
  expect(await reader.read(calendar, both, null, signal)).toEqual({ state: "blocked", reason: "revoked" });
  expect(await reader.read(mail, both, null, signal)).toMatchObject({ state: "blocked" });
  expect(await reader.authorize({ ...both, calendar: null }, signal)).toBe(true);
  release();
  expect(await pending).toMatchObject({ state: "blocked" });
  expect(await reader.read(calendar, both, null, signal)).toMatchObject({ state: "blocked" });
});

mac("preserves independent progress and revocation across restart with explicit partial reauthorization", async () => {
  const launch = await setup();
  const worker = await launch(true);
  expect(await worker.changeSource({ scope, epoch: 0, action: "gmail" })).toMatchObject({ epoch: 1 });
  expect(await worker.changeSource({ scope, epoch: 1, action: "family" })).toMatchObject({ google: both });
  const result = await worker.readGoogle({ ...mail, epoch: 2 }, signal);
  if (result.state !== "complete") throw Error("Missing mail receipt");
  expect(await worker.readGoogle({ ...calendar, epoch: 2 }, signal)).toMatchObject({ state: "complete", previous: null });
  expect(await worker.readGoogle({ ...mail, epoch: 2, operation: "messages.send" } as unknown as GoogleRequest, signal))
    .toEqual({ state: "blocked", reason: "invalid" });
  expect(await worker.readGoogle({ ...mail, epoch: 2, scope: { ...scope, generation: 2 } }, signal)).toMatchObject({ state: "blocked" });
  expect(await worker.readGoogle({ ...mail, epoch: 2, scope: { ...scope, account: "other" } }, signal)).toMatchObject({ state: "blocked" });
  await worker.stop();
  const resumed = await launch(false);
  expect(await resumed.readGoogle({ ...mail, epoch: 2 }, signal)).toMatchObject({ previous: result.checkpoint });
  expect(await resumed.changeSource({ scope, epoch: 2, action: "revoke" })).toMatchObject({ epoch: 3, google: { reauthorize: true } });
  await resumed.stop();
  const next = await launch(false);
  expect((await next.sources())[0]?.google).toEqual({ gmail: false, calendar: null, reauthorize: true });
  expect(await next.changeSource({ scope, epoch: 3, action: "primary" })).toMatchObject({ epoch: 4 });
  for (const input of [{ ...mail, epoch: 4 }, { ...calendar, epoch: 4 }, { ...calendar, epoch: 2 }]) {
    expect(await next.readGoogle(input, signal)).toMatchObject({ state: "blocked" });
  }
  expect(await next.readGoogle({ ...calendar, resource: "primary", epoch: 4 }, signal)).toMatchObject({ state: "complete" });
});

mac("fences previous workers, preserves opt-out progress and recovers an interrupted grant", async () => {
  const { options, launch } = await fixture();
  const legacy = await launch(true);
  await legacy.stop();
  const start = () => startAdvisoryService({ ...options, syntheticGoogle: true });
  const worker = await start();
  onTestFinished(() => worker.stop());
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  const result = await worker.readGoogle(mail, signal);
  if (result.state !== "complete") throw Error("Missing mail receipt");
  await worker.stop();
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  const old = { path: join(options.root, file), key: options.enrollments[0].key, create: false, migrations: [async () => {}, async () => {}] };
  await expect(withTransaction(old, tx => tx.all("SELECT 1"))).rejects.toThrow("Unsupported transaction schema");
  await expect(withTransaction({ ...old, migrations: [...old.migrations, async () => {}] },
    tx => tx.all("SELECT 1"))).rejects.toThrow("Unsupported transaction schema");
  const disabled = await launch();
  expect((await disabled.sources())[0]?.google).toBeUndefined();
  expect(await disabled.readGoogle(mail, signal)).toMatchObject({ state: "blocked" });
  await disabled.stop();
  const restored = await start();
  onTestFinished(() => restored.stop());
  expect(await restored.readGoogle(mail, signal)).toMatchObject({ state: "blocked" });
  expect(await restored.readGoogle({ ...mail, epoch: 2 }, signal)).toMatchObject({ previous: result.checkpoint });
  await restored.stop();
  const previous = { ...old, migrations: [...old.migrations, async () => {}, async () => {}] };
  await expect(withTransaction(previous, tx => tx.all("SELECT 1"))).rejects.toThrow("Unsupported transaction schema");
  await withTransaction({ ...old, migrations: [...previous.migrations, upgradeCalendar] }, tx =>
    tx.run("UPDATE google_access SET calendar='family',epoch=3"));
  const recovered = await start();
  onTestFinished(() => recovered.stop());
  expect((await recovered.sources())[0]?.google).toEqual({ gmail: false, calendar: null, reauthorize: true });
  expect(await recovered.readGoogle({ ...calendar, epoch: 2 }, signal)).toMatchObject({ state: "blocked" });
});

mac("does not restore access from a pre-revocation enrollment", async () => {
  const { options } = await fixture();
  const start = () => startAdvisoryService({ ...options, syntheticGoogle: true });
  const worker = await startAdvisoryService({ ...options, syntheticGoogle: true, create: true });
  onTestFinished(() => worker.stop());
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  await worker.stop();
  const file = (await readdir(options.root)).find(name => name.startsWith("memory-"))!;
  const path = join(options.root, file);
  const old = await readFile(path);
  const active = await start();
  onTestFinished(() => active.stop());
  expect(await active.changeSource({ scope, epoch: 1, action: "revoke" })).toMatchObject({ epoch: 2 });
  await active.stop();
  await writeFile(path, old);
  const resumed = await start();
  onTestFinished(() => resumed.stop());
  expect(await resumed.readGoogle({ ...mail, epoch: 2 }, signal)).toMatchObject({ state: "blocked" });
  expect((await resumed.sources())[0]?.google?.reauthorize).toBe(true);
});

it("expires delayed refresh and drops an outstanding read after cancellation", async () => {
  const read = vi.fn(provider.read);
  let deliver!: () => void;
  const wait = new Promise<void>(resolve => { deliver = resolve; });
  const reader = createReader(subject, { ...provider, read, async refresh(...args) {
    await wait;
    return provider.refresh(...args);
  } });
  expect(await reader.authorize(both, signal)).toBe(true);
  const controller = new AbortController();
  const expired = reader.read({ ...mail, deadlineMs: 10 }, both, null, signal);
  const cancelled = reader.read(calendar, both, null, controller.signal);
  controller.abort();
  expect(await cancelled).toMatchObject({ state: "blocked" });
  expect(await expired).toMatchObject({ state: "blocked" });
  deliver();
  await wait;
  expect(read).not.toHaveBeenCalled();
});

mac.each(["direct", "late", "late read", "paused", "resumed", "replaced", "refused replacement", "accepted replacement"])(
  "applies %s provider denial only to the matching encrypted grant", async timing => {
  const { options } = await fixture();
  const worker = await startAdvisoryService({ ...options, syntheticGoogle: true, create: true });
  onTestFinished(() => worker.stop());
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  const mailOnly = timing.endsWith(" replacement");
  if (!mailOnly) await worker.changeSource({ scope, epoch: 1, action: "family" });
  await worker.stop();
  const { root, key, enrollments } = options;
  const migrations = [async () => {}, async () => {}, async () => {}];
  const registry = { path: join(root, "advice.db"), key, migrations, create: false };
  const slot = fingerprint(key, "scope", identity(scope));
  const account = { ...registry, migrations: [...migrations, async () => {}, upgradeCalendar], path: join(root, "memory-" + slot + ".db"), key: enrollments[0].key };
  const memory = await withTransaction(registry, tx => openMemory(tx, root, key, false, enrollments));
  const base = simulatedGoogle(slot);
  const read = vi.fn(base.read);
  let start!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { start = resolve; });
  const wait = new Promise<void>(resolve => { release = resolve; });
  const deny = async () => { start(); await wait; return null; };
  if (timing === "late read") read.mockImplementationOnce(deny);
  const google = googleStore(slot, work => withTransaction(account, work), {
    ...base, read, acquire: timing === "refused replacement" ? async () => null : base.acquire,
    refresh: timing === "late read" ? base.refresh : vi.fn(base.refresh).mockImplementationOnce(deny),
  });
  const changed = vi.fn();
  const service = lifecycle(registry, root, enrollments, memory, google, changed);
  const controller = new AbortController();
  let epoch = mailOnly ? 1 : 2;
  const attempt = service.readGoogle({ ...mail, epoch }, controller.signal, async () => true);
  await started;
  if (timing !== "direct") {
    controller.abort();
    expect(await attempt).toEqual({ state: "blocked", reason: "retry" });
  }
  async function change(action: "pause" | "resume" | "primary") {
    expect(await service.change({ scope, epoch, action })).toMatchObject({ epoch: ++epoch });
  }
  if (["paused", "resumed", "replaced"].includes(timing)) await change("pause");
  if (timing === "resumed" || timing === "replaced") await change("resume");
  const replaced = timing === "replaced" || timing === "accepted replacement";
  if (replaced) await change("primary");
  if (timing === "refused replacement") {
    expect(await service.change({ scope, epoch, action: "primary" })).toBeNull();
    expect((await service.sources())[0]).toMatchObject({ epoch, google: { gmail: true, calendar: null } });
  }
  release();
  if (timing === "direct") expect(await attempt).toEqual({ state: "blocked", reason: "revoked" });
  if (replaced) {
    await tick();
    expect(await service.readGoogle({ ...mail, epoch }, signal, async () => true)).toMatchObject({ state: "complete" });
    expect((await service.sources())[0]).toMatchObject({ epoch, google: { gmail: true, calendar: "primary" } });
    expect(changed).not.toHaveBeenCalled();
    return;
  }
  epoch++;
  await vi.waitFor(() => expect(changed).toHaveBeenCalledWith(
    expect.objectContaining({ scope, epoch, state: timing === "paused" ? "paused" : "active" }),
  ), { timeout: 1000 });
  if (timing === "paused") await change("resume");
  expect(changed).toHaveBeenCalledTimes(1);
  expect(await service.readGoogle({ ...calendar, epoch }, signal, async () => true)).toMatchObject({ state: "blocked" });
  expect(read).toHaveBeenCalledTimes(timing === "late read" ? 1 : 0);
  const resumed = await startAdvisoryService({ ...options, syntheticGoogle: true });
  onTestFinished(() => resumed.stop());
  expect((await resumed.sources())[0]).toMatchObject({ epoch, google: { gmail: false, calendar: null, reauthorize: true } });
  expect(await resumed.changeSource({ scope, epoch, action: "gmail" })).toMatchObject({ epoch: ++epoch });
  expect(await resumed.readGoogle({ ...mail, epoch }, signal)).toMatchObject({ state: "complete" });
  expect(await resumed.readGoogle({ ...calendar, epoch }, signal)).toMatchObject({ state: "blocked" });
});

mac("leaves progress unchanged after cancellation during dispatch", async () => {
  const launch = await setup();
  const worker = await launch(true);
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  const controller = new AbortController();
  const pending = worker.readGoogle(mail, controller.signal);
  await tick();
  controller.abort();
  expect(await pending).toMatchObject({ state: "blocked" });
  expect(await worker.readGoogle(mail, signal)).toMatchObject({ state: "complete", previous: null });
});

mac("rejects a second Google principal when a restart omits the first active enrollment", async () => {
  const { options } = await fixture();
  const first = await startAdvisoryService({ ...options, syntheticGoogle: true, create: true });
  onTestFinished(() => first.stop());
  await first.changeSource({ scope, epoch: 0, action: "gmail" });
  await first.stop();
  const next = { ...options, syntheticGoogle: true, enrollments: [
    { scope: { ...scope, account: "second" }, key: randomBytes(32), create: true },
  ] } as const;
  const attempt = startAdvisoryService(next).then(async worker => { await worker.stop(); });
  await expect(attempt).rejects.toMatchObject({ status: "blocked" });
  const resumed = await startAdvisoryService({ ...options, syntheticGoogle: true });
  onTestFinished(() => resumed.stop());
  expect(await resumed.changeSource({ scope, epoch: 1, action: "disconnect" })).toMatchObject({ state: "disconnected" });
  await resumed.stop();
  const replacement = await startAdvisoryService(next);
  onTestFinished(() => replacement.stop());
  expect((await replacement.sources())[0]?.google).toEqual({ gmail: false, calendar: null, reauthorize: false });
  expect(await replacement.readGoogle(mail, signal)).toMatchObject({ state: "blocked" });
});

it("fences both sources when a definitive denial arrives after the last waiter cancelled", async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const refresh = vi.fn(provider.refresh).mockImplementationOnce(async () => { await wait; return null; });
  const read = vi.fn(provider.read);
  const reader = createReader(subject, { ...provider, read, refresh });
  expect(await reader.authorize(both, signal)).toBe(true);
  const cancel = new AbortController();
  const first = reader.read(mail, both, null, cancel.signal);
  cancel.abort();
  expect(await first).toMatchObject({ state: "blocked" });
  release();
  await tick();
  expect(await reader.read(calendar, both, null, signal)).toMatchObject({ state: "blocked" });
  expect(read).not.toHaveBeenCalled();
  expect(refresh).toHaveBeenCalledTimes(1);
});

mac("settles queued reads on abort and deadline before a prior job finishes", async () => {
  const launch = await setup();
  const worker = await launch(true);
  await worker.changeSource({ scope, epoch: 0, action: "gmail" });
  let finished = false;
  const blocker = worker.submit({ id: "busy", revision: 1, text: "pending", proposal: null, delayMs: 250 })
    .finally(() => { finished = true; });
  const cancel = new AbortController();
  const cancelled = worker.readGoogle(mail, cancel.signal);
  const expired = worker.readGoogle({ ...mail, deadlineMs: 10 }, signal);
  cancel.abort();
  const results = await Promise.all([cancelled, expired]);
  const settledEarly = !finished;
  await blocker;
  expect(results.map(row => row.state)).toEqual(["blocked", "blocked"]);
  expect(settledEarly).toBe(true);
  expect(await worker.readGoogle(mail, signal)).toMatchObject({ state: "complete", previous: null });
});

it("does not apply an old refresh denial to a newly confirmed grant", async () => {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const refresh = vi.fn(provider.refresh).mockImplementationOnce(async () => { await wait; return null; });
  const loss = vi.fn(async () => {});
  const reader = createReader(subject, { ...provider, refresh }, undefined, loss);
  expect(await reader.authorize(both, signal)).toBe(true);
  const pending = reader.read(mail, both, null, signal);
  const replacement = { ...both, calendar: null };
  expect(await reader.authorize(replacement, signal)).toBe(true);
  release();
  await tick();
  expect(await pending).toMatchObject({ state: "blocked" });
  expect(loss).not.toHaveBeenCalled();
  expect(await reader.read(mail, replacement, null, signal)).toMatchObject({ state: "complete" });
});
