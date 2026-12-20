import { readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { inventoryCheck, transitions } from "./evals/assistant/providers/coverage.ts";
import { reader } from "./evals/assistant/providers/fixtures.ts";
import { decisions, enroll, load, sync as run } from "./evals/assistant/providers/replay.ts";
import { cursor, request } from "./evals/assistant/providers/source.ts";
import type { Result, Source } from "./evals/assistant/providers/source.ts";

const sync = run.bind(null, inventoryCheck());
const grant = { enrollment: "alpha", generation: 1 };
const next = { ...grant, generation: 2 };
const other = { ...grant, enrollment: "beta" };
const providers = ["gmail", "calendar"] as const;
let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "provider-replay-"));
  enroll(root, grant);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("withholds all-clear on a partial calendar rebuild", () => {
  expect(decisions({ gmail: { stale: false, items: [] }, calendar: { stale: true, items: [] } })).toBeNull();
});

async function initial() {
  for (const id of providers) {
    expect(await sync(root, grant, id, reader(grant, id, { duplicate: true }))).toBe("complete");
    const state = load(root, grant);
    expect(state[id].items).toHaveLength(1);
    expect(state[id].checkpoint).toBe(cursor(grant, id, transitions[id][0]!));
    expect(state.pending).toEqual(id === "gmail" ? null : ["parcel/instance"]);
  }
}

it("replays both readers from disk, reconciles the moved instance and withdraws exactly once", async () => {
  await initial();
  for (const id of providers) {
    expect(await sync(root, grant, id, reader(grant, id))).toBe("complete");
    expect(load(root, grant)[id].checkpoint).toBe(cursor(grant, id, transitions[id][1]!));
  }
  expect(load(root, grant).calendar.items).toMatchObject([{ revision: "v2", payload: {
    start: "2026-12-14T10:00:00.000Z", original: "2026-12-14T08:00:00.000Z", series: "series" } }]);
  expect(load(root, grant).pending).toEqual(["parcel/instance"]);
  for (const id of ["calendar", "gmail"] as const) {
    for (let replay = 0; replay < 2; replay++) {
      expect(await sync(root, grant, id, reader(grant, id))).toBe("complete");
      const state = load(root, grant);
      expect(state[id].items).toMatchObject([{ change: "delete", payload: null }]);
      expect(state[id].checkpoint).toBe(cursor(grant, id, transitions[id][3]!));
      expect(state.pending).toEqual([]);
    }
  }
});

for (const id of providers) {
  const peer = id === "gmail" ? "calendar" : "gmail";
  const status = id === "gmail" ? 404 : 410;
  const source = reader(grant, id);
  const input = request(grant, id);
  const read = (value: unknown) => source.read(value as typeof input, new AbortController().signal);
  const replay = (adapter: Source) => sync(root, grant, id, adapter);

  it(`${id} rejects malformed requests and foreign tokens before serving pages`, async () => {
    for (const patch of [{ limit: 3 }, { deadlineMs: Infinity }, other, next, { resource: "all" },
      { url: "invalid" }, { version: 2 }, { page: " " }, { checkpoint: "fake" },
      { page: cursor(other, id, "page") }, ...[other, next].map(owner =>
        ({ checkpoint: cursor(owner, id, transitions[id][0]!) }))]) {
      expect(await read({ ...input, ...patch })).toEqual({ state: "blocked", reason: "invalid" });
    }
    expect(await source.read(input, AbortSignal.abort())).toMatchObject({ reason: "invalid" });
    const first = await read(input);
    if (first.state !== "more") throw Error("Missing first page");
    expect(await read({ ...input, checkpoint: cursor(grant, id, transitions[id][0]!), page: first.nextPage }))
      .toMatchObject({ reason: "invalid" });
  });

  it(`${id} rejects invalid manifests, envelopes, payloads, limits and repeated tokens`, async () => {
    await initial();
    const before = load(root, grant)[id];
    const item = before.items[0]!;
    const final = { state: "complete", checkpoint: before.checkpoint,
      through: before.through, items: [item] };
    const badManifest = { ...source.manifest, version: 2 };
    const spy = vi.fn(source.read);
    expect(await replay({ manifest: badManifest as Source["manifest"], read: spy })).toBe("invalid");
    expect(spy).not.toHaveBeenCalled();
    for (const patch of [{ through: "yesterday" }, { checkpoint: "" }, { secret: true },
      { state: "blocked", reason: "reset" }, { items: [item, item, item] }, { items: [null] },
      { items: [{ ...item, payload: { ...item.payload, priority: true } }] },
      { items: [{ ...item, revision: "" }] }, { items: [{ ...item, observed: "bad" }] },
      { items: [{ ...item, kind: "review" }] }, { items: [{ ...item, payload: null }] },
      { items: [{ ...item, id: "x".repeat(5000) }] }]) {
      expect(await replay({ ...source, read: async () => ({ ...final, ...patch }) as Result })).toBe("invalid");
    }
    for (const repeat of [true, false]) {
      let count = 0;
      expect(await replay({ ...source, read: async () => {
        count++;
        return { state: "more", items: [], nextPage: cursor(grant, id, repeat ? "loop" : String(count)) };
      } })).toBe("invalid");
      expect(count).toBe(repeat ? 2 : 4);
    }
    expect(load(root, grant)[id]).toMatchObject({ stale: true, items: before.items, checkpoint: before.checkpoint });
    expect(load(root, grant).pending).toBeNull();
  });

  it(`${id} isolates ${status}, survives an interrupted rebuild and exposes horizon gaps`, async () => {
    await initial();
    const before = load(root, grant);
    expect(await replay(reader(grant, id, { status: status === 410 ? 404 : 410 }))).toBe("invalid");
    expect(await replay(reader(grant, id, { status }))).toBe("reset");
    const rebuild = reader(grant, id, { rebuilding: true });
    await expect(replay({ ...rebuild, read: async (req, signal) => {
      expect(req.checkpoint).toBeUndefined();
      if (req.page) throw Error("Interrupted");
      return rebuild.read(req, signal);
    } })).rejects.toThrow("Interrupted");
    expect(await replay(reader(grant, id, { rebuilding: true, gap: true }))).toBe("unsupported");
    expect(load(root, grant)[peer]).toEqual(before[peer]);
    expect(await sync(root, grant, peer, reader(grant, peer))).toBe("complete");
    const restart = load(root, grant);
    expect(restart[id]).toMatchObject({ stale: true, rebuild: true,
      items: before[id].items, checkpoint: before[id].checkpoint });
    expect(restart.pending).toBeNull();
    expect(await replay(rebuild)).toBe("complete");
    expect(load(root, grant)[id].checkpoint).toBe(cursor(grant, id, transitions[id][2]!));
    expect(load(root, grant).pending).toEqual(["parcel/instance"]);
  });

  it(`${id} fences late replies, revoked peers and stale generations across restarts`, async () => {
    await initial();
    enroll(root, other);
    expect(load(root, other)[id].items).toEqual([]);
    expect(await replay(reader(other, id))).toBe("invalid");
    expect(await replay(reader(grant, id, { status: 403 }))).toBe("denied");
    expect(load(root, grant).pending).toBeNull();
    expect(await sync(root, grant, peer, reader(grant, peer))).toBe("denied");
    expect(await sync(root, other, id, reader(other, id))).toBe("complete");
    enroll(root, next);
    const fresh = reader(next, id);
    const newer = { ...next, generation: 3 };
    await expect(sync(root, next, id, { ...fresh, read: async (req, signal) => {
      if (req.page) enroll(root, newer);
      return fresh.read(req, signal);
    } })).rejects.toThrow("Expired generation");
    expect(load(root, newer)[id].items).toEqual([]);
    expect(() => enroll(root, grant)).toThrow("Expired generation");
  });

  it(`${id} respects persistent backoff`, async () => {
    const spy = vi.fn(source.read);
    expect(await sync(root, grant, id, reader(grant, id, { status: 429 }), 100)).toBe("retry");
    expect(await sync(root, grant, id, { ...source, read: spy }, 2099)).toBe("retry");
    expect(spy).not.toHaveBeenCalled();
    expect(await sync(root, grant, id, source, 2100)).toBe("complete");
  });
}

it("rejects extra grant fields and a damaged persisted coverage record", async () => {
  await initial();
  expect(() => enroll(root, { ...other, url: "untrusted" } as typeof other)).toThrow("Invalid grant");
  const file = join(root, "alpha.json");
  const damaged = JSON.parse(readFileSync(file, "utf8"));
  damaged.calendar.items = [];
  damaged.pending = [];
  writeFileSync(file, JSON.stringify(damaged));
  expect(() => load(root, grant)).toThrow("Invalid receipt");
});

for (const id of providers) {
  it(`${id} rejects incomplete final pages, regressed watermarks and replays after deletion`, async () => {
    await initial();
    const source = reader(grant, id);
    const old = load(root, grant)[id];
    for (let i = 0; i < 2; i++) expect(await sync(root, grant, id, source)).toBe("complete");
    const tombstone = load(root, grant)[id];
    const complete = { state: "complete", through: tombstone.through!, checkpoint: tombstone.checkpoint!,
      items: tombstone.items } as const;
    for (const patch of [{ items: old.items }, { items: old.items, checkpoint: old.checkpoint! },
      { through: "2026-12-13T06:00:00.000Z", items: [] },
      { checkpoint: cursor(other, id, transitions[id][3]!) }]) {
      const read = vi.fn<Source["read"]>(async (req, signal) =>
        req.page ? { ...complete, ...patch } : source.read(req, signal));
      expect(await sync(root, grant, id, { ...source, read })).toBe("invalid");
      expect(read).toHaveBeenCalledTimes(2);
      expect(load(root, grant)[id].items).toEqual(tombstone.items);
      expect(load(root, grant).pending).toBeNull();
    }
    enroll(root, next);
    expect(await sync(root, next, id, { ...source, read: async () => ({
      ...complete, items: [], checkpoint: cursor(next, id, transitions[id][0]!) }) })).toBe("invalid");
    expect(load(root, next)[id].stale).toBe(true);
  });

  it(`${id} discards a late final page after the peer loses its grant`, async () => {
    const peer = id === "gmail" ? "calendar" : "gmail";
    const source = reader(grant, id);
    expect(await sync(root, grant, id, { ...source, read: async (req, signal) => {
      if (req.page) await sync(root, grant, peer, reader(grant, peer, { status: 403 }));
      return source.read(req, signal);
    } })).toBe("invalid");
    expect(load(root, grant)[id].items).toEqual([]);
    expect(load(root, grant).pending).toBeNull();
  });
}

it("accepts independent IDs and a visit starting exactly when delivery ends", async () => {
  for (const id of providers) {
    expect(await run(inventoryCheck(true), root, grant, id, reader(grant, id, { alternate: true }))).toBe("complete");
  }
  const state = load(root, grant);
  expect(state.gmail.items[0]?.id).toBe("letter");
  expect(state.calendar.items[0]?.id).toBe("visit");
  expect(state.pending).toEqual([]);
});

it("rejects altered times for a known revision even on an otherwise complete first sync", async () => {
  const source = reader(grant, "calendar");
  expect(await sync(root, grant, "calendar", { ...source, read: async (req, signal) => {
    const result = await source.read(req, signal);
    if (result.state === "more") result.items[0]!.payload!.start = "2026-12-14T11:00:00.000Z";
    return result;
  } })).toBe("invalid");
  expect(load(root, grant).pending).toBeNull();
});

it("aborts a stalled read and leaves durable coverage stale", async () => {
  await initial();
  vi.useFakeTimers();
  try {
    let signal: AbortSignal | undefined;
    const pending = sync(root, grant, "gmail", { ...reader(grant, "gmail"),
      read: (_, abort) => { signal = abort; return new Promise(() => {}); } });
    const check = expect(pending).rejects.toThrow("Deadline");
    await vi.advanceTimersByTimeAsync(1000);
    await check;
    expect(signal?.aborted).toBe(true);
    expect(load(root, grant).pending).toBeNull();
    expect(load(root, grant).gmail.stale).toBe(true);
  } finally {
    vi.useRealTimers();
  }
});

it("rejects a missing first page even when the remaining page has the same valid cursor", async () => {
  const source = reader(grant, "gmail");
  const input = request(grant, "gmail");
  const signal = new AbortController().signal;
  const first = await source.read(input, signal);
  if (first.state !== "more") throw Error("Missing first page");
  const last = await source.read({ ...input, page: first.nextPage }, signal);
  expect(last).toMatchObject({ state: "complete", checkpoint: cursor(grant, "gmail", "101") });
  expect(await sync(root, grant, "gmail", { ...source, read: async () => last })).toBe("invalid");
  expect(load(root, grant).gmail).toMatchObject({ stale: true, items: [] });
});

it("requires the moved instance on rebuild and refuses resurrection after cancellation", async () => {
  await initial();
  const original = load(root, grant).calendar.items;
  const replay = (source = reader(grant, "calendar")) => sync(root, grant, "calendar", source);
  const expired = reader(grant, "calendar", { status: 410 });
  const rebuild = reader(grant, "calendar", { rebuilding: true });
  expect(await replay()).toBe("complete");
  const moved = load(root, grant).calendar;
  expect(moved.items).toMatchObject([{ revision: "v2", payload: { start: "2026-12-14T10:00:00.000Z" } }]);
  expect(await replay(expired)).toBe("reset");
  expect(await replay({ ...rebuild, read: async (req, signal) => {
    const page = await rebuild.read(req, signal);
    return page.state === "more" ? { ...page, items: original } : page;
  } })).toBe("invalid");
  expect(load(root, grant).calendar).toMatchObject({ stale: true, items: moved.items, checkpoint: moved.checkpoint });
  expect(load(root, grant).pending).toBeNull();
  expect(await replay(rebuild)).toBe("complete");
  expect(load(root, grant).calendar).toMatchObject({ stale: false, items: moved.items,
    checkpoint: cursor(grant, "calendar", "sync3") });
  expect(await replay()).toBe("complete");
  expect(load(root, grant).pending).toEqual([]);
  expect(await replay(expired)).toBe("reset");
  expect(await replay(rebuild)).toBe("invalid");
  expect(load(root, grant).calendar).toMatchObject({ stale: true, items: [{ change: "delete" }] });
  expect(load(root, grant).pending).toBeNull();
});

for (const id of providers) {
  it(`${id} applies a delayed denial over a newer success only within the same generation`, async () => {
    for (const replace of [false, true]) {
      const owner = replace ? next : grant;
      if (replace) enroll(root, next);
      const target = replace ? { ...next, generation: 3 } : grant;
      const forbidden = reader(owner, id, { status: 403 });
      const late = sync(root, owner, id, { ...forbidden, read: async (req, signal) => {
        if (replace) enroll(root, target);
        for (const provider of providers) {
          expect(await sync(root, target, provider, reader(target, provider))).toBe("complete");
        }
        expect(load(root, target).pending).toEqual(["parcel/instance"]);
        return forbidden.read(req, signal);
      } });
      if (replace) await expect(late).rejects.toThrow("Expired generation");
      else expect(await late).toBe("denied");
      const state = load(root, target);
      expect(state.denied).toBe(!replace);
      expect(state.gmail.stale).toBe(!replace);
      expect(state.calendar.stale).toBe(!replace);
      expect(state.pending).toEqual(replace ? ["parcel/instance"] : null);
    }
  });
}
