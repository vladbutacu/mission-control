// @vitest-environment happy-dom
/* global document, HTMLElement, Transferable */
import { readFileSync } from "node:fs";
import path from "node:path";
import { h, render } from "preact";
import { act } from "preact/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEngineClient, type WorkerLike } from "../src/ui/workers/engine-client.ts";
import {
  createEngineHandler,
  type EngineLike,
  type SearchHit,
  type WorkerRequest,
  type WorkerResponse
} from "../src/ui/workers/engine-protocol.ts";
import { encodePaletteRecords } from "../src/ui/workers/palette-records.ts";
import { useRustEngine, type RustEngine } from "../src/ui/workers/use-rust-engine.ts";
import { rankHits } from "../src/ui/overlays/palette-rank.ts";
import { bestFuzzyScore, fuzzyScore } from "./helpers/palette-fuzzy-reference.ts";

interface Fixture {
  cases: Array<{
    name: string;
    query: string;
    items: Array<{ label: string; section: string; meta?: string }>;
    hits: SearchHit[];
  }>;
  pairs: Array<{ query: string; text: string; score: number }>;
}
const fixture = JSON.parse(
  readFileSync(path.join(process.cwd(), "engine/tests/fixtures/palette-parity.json"), "utf8")
) as Fixture;

describe("palette parity fixture", () => {
  // engine/src/tests.rs checks the Rust engine against the same file, so both sides meet here.
  it("holds the scores the frozen TypeScript scorer gives", () => {
    for (const p of fixture.pairs) expect(fuzzyScore(p.query, p.text), `${p.query} / ${p.text}`).toBe(p.score);
  });

  it("holds the ranking the frozen TypeScript scorer gives", () => {
    for (const c of fixture.cases) {
      const term = c.query.trim();
      const hits = term
        ? c.items
            .map((it, id) => ({ id, score: bestFuzzyScore(term, [it.label, it.section, it.meta]) }))
            .filter((h) => h.score >= 0)
            .sort((a, b) => b.score - a.score || a.id - b.id)
        : [];
      expect(hits, c.name).toEqual(c.hits);
    }
  });
});

describe("palette records and ranking", () => {
  it("encodes one line per item and keeps empty fields", () => {
    const text = new TextDecoder().decode(
      encodePaletteRecords([{ label: "A\nB", section: "S" }, { label: "", section: "", meta: "m" }])
    );
    expect(text).toBe("A B\u001fS\u001f\n\u001f\u001fm");
  });

  it("encodes no items as an empty buffer", () => {
    expect(encodePaletteRecords([]).byteLength).toBe(0);
  });

  it("orders by score and breaks ties by label, ignoring unknown ids", () => {
    const items = [{ label: "beta" }, { label: "alpha" }, { label: "top" }];
    const hits = [
      { id: 0, score: 5 },
      { id: 1, score: 5 },
      { id: 2, score: 9 },
      { id: 7, score: 100 }
    ];
    expect(rankHits(items, hits).map((i) => i.label)).toEqual(["top", "alpha", "beta"]);
  });
});

function fakeEngine(overrides: Partial<EngineLike> = {}): EngineLike {
  return {
    ingestBuffer: (raw) => new TextDecoder().decode(raw).split("\n").length,
    searchBatch: (q) => [{ id: q.term.length, score: 1 }],
    ...overrides
  };
}

describe("engine worker protocol", () => {
  it("answers every request with its own id", async () => {
    const handle = createEngineHandler(async () => fakeEngine());
    expect(await handle({ id: 7, type: "INIT" })).toEqual({ id: 7, ok: true, type: "INIT" });
    expect(await handle({ id: 8, type: "INGEST", buffer: new TextEncoder().encode("a\nb") })).toEqual({
      id: 8,
      ok: true,
      type: "INGEST",
      count: 2
    });
    const res = await handle({ id: 9, type: "SEARCH", query: { term: "abc", limit: 5 } });
    expect(res).toMatchObject({ id: 9, ok: true, type: "SEARCH", hits: [{ id: 3, score: 1 }] });
  });

  it("rejects work before INIT with an error response, not a throw", async () => {
    const handle = createEngineHandler(async () => fakeEngine());
    const res = await handle({ id: 1, type: "SEARCH", query: { term: "a", limit: 1 } });
    expect(res).toEqual({ id: 1, ok: false, error: expect.stringContaining("INIT") });
  });

  it("loads the engine once for repeated INIT", async () => {
    const load = vi.fn(async () => fakeEngine());
    const handle = createEngineHandler(load);
    await Promise.all([handle({ id: 1, type: "INIT" }), handle({ id: 2, type: "INIT" })]);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it("turns engine and load failures into error responses", async () => {
    const bad = createEngineHandler(async () => {
      throw new Error("wasm failed");
    });
    expect(await bad({ id: 1, type: "INIT" })).toEqual({ id: 1, ok: false, error: "wasm failed" });

    const handle = createEngineHandler(async () =>
      fakeEngine({
        ingestBuffer: () => {
          throw new Error("Invalid UTF-8 buffer");
        }
      })
    );
    await handle({ id: 1, type: "INIT" });
    expect(await handle({ id: 2, type: "INGEST", buffer: new Uint8Array([0xff]) })).toEqual({
      id: 2,
      ok: false,
      error: "Invalid UTF-8 buffer"
    });
  });
});

/** A worker that answers through the real handler, optionally holding replies back. */
class FakeWorker implements WorkerLike {
  onmessage: WorkerLike["onmessage"] = null;
  onerror: WorkerLike["onerror"] = null;
  terminated = false;
  sent: Array<{ message: WorkerRequest; transfer: Transferable[] }> = [];
  held: WorkerResponse[] = [];
  hold = false;
  private handle = createEngineHandler(async () => fakeEngine());

  postMessage(message: WorkerRequest, transfer: Transferable[]): void {
    this.sent.push({ message, transfer });
    void this.handle(message).then((res) => {
      if (this.hold && res.ok && res.type === "SEARCH") this.held.push(res);
      else this.onmessage?.({ data: res } as MessageEvent<WorkerResponse>);
    });
  }
  terminate(): void {
    this.terminated = true;
  }
}

describe("engine client", () => {
  it("sends INIT first, then INGEST with the buffer transferred", async () => {
    const worker = new FakeWorker();
    const client = createEngineClient(worker);
    const buffer = new TextEncoder().encode("a\u001f\u001f");
    expect(await client.ingestBuffer(buffer)).toBe(1);
    expect(worker.sent.map((s) => s.message.type)).toEqual(["INIT", "INGEST"]);
    expect(worker.sent[1]?.transfer).toEqual([buffer.buffer]);
    expect(new Set(worker.sent.map((s) => s.message.id)).size).toBe(2);
  });

  it("matches out-of-order replies to their requests by id", async () => {
    const worker = new FakeWorker();
    const client = createEngineClient(worker);
    await client.ready;
    worker.hold = true;
    const first = client.searchBatch({ term: "a", limit: 1 });
    const second = client.searchBatch({ term: "abc", limit: 1 });
    await vi.waitFor(() => expect(worker.held).toHaveLength(2));
    for (const res of [...worker.held].reverse()) worker.onmessage?.({ data: res } as MessageEvent<WorkerResponse>);
    expect((await first).hits).toEqual([{ id: 1, score: 1 }]);
    expect((await second).hits).toEqual([{ id: 3, score: 1 }]);
  });

  it("rejects ready and later calls when the worker errors", async () => {
    const worker = new FakeWorker();
    worker.postMessage = () => undefined;
    const client = createEngineClient(worker);
    worker.onerror?.({ message: "boom" } as ErrorEvent);
    await expect(client.ready).rejects.toThrow("boom");
    await expect(client.searchBatch({ term: "a", limit: 1 })).rejects.toThrow("boom");
  });

  it("rejects an error response for that request only", async () => {
    const worker = new FakeWorker();
    const client = createEngineClient(worker);
    await expect(client.searchBatch({ term: "a", limit: 1 })).resolves.toBeDefined();
    const bad = createEngineClient(
      Object.assign(new FakeWorker(), {
        postMessage(this: FakeWorker, m: WorkerRequest) {
          const res: WorkerResponse = m.type === "INIT" ? { id: m.id, ok: true, type: "INIT" } : { id: m.id, ok: false, error: "no" };
          queueMicrotask(() => this.onmessage?.({ data: res } as MessageEvent<WorkerResponse>));
        }
      })
    );
    await expect(bad.ingestBuffer(new Uint8Array(1))).rejects.toThrow("no");
  });

  it("terminates the worker and rejects pending work on dispose", async () => {
    const worker = new FakeWorker();
    const client = createEngineClient(worker);
    await client.ready;
    worker.hold = true;
    const pending = client.searchBatch({ term: "a", limit: 1 });
    await vi.waitFor(() => expect(worker.held).toHaveLength(1));
    client.dispose();
    await expect(pending).rejects.toThrow("disposed");
    expect(worker.terminated).toBe(true);
  });
});

describe("useRustEngine", () => {
  let root: HTMLElement | null = null;
  const workers: FakeWorker[] = [];

  afterEach(() => {
    if (root) act(() => render(null, root as HTMLElement));
    root?.remove();
    root = null;
    workers.length = 0;
    vi.unstubAllGlobals();
  });

  function mount(seen: { engine?: RustEngine }): void {
    vi.stubGlobal(
      "Worker",
      class extends FakeWorker {
        constructor() {
          super();
          workers.push(this);
        }
      }
    );
    function Probe() {
      seen.engine = useRustEngine();
      return null;
    }
    root = document.createElement("div");
    document.body.appendChild(root);
    act(() => render(h(Probe, null), root as HTMLElement));
  }

  it("starts no worker until it mounts, becomes ready, and searches", async () => {
    const seen: { engine?: RustEngine } = {};
    expect(workers).toHaveLength(0);
    mount(seen);
    expect(workers).toHaveLength(1);
    await vi.waitFor(() => expect(seen.engine?.ready).toBe(true));
    const { hits } = await seen.engine!.searchBatch({ term: "ab", limit: 3 });
    expect(hits).toEqual([{ id: 2, score: 1 }]);
  });

  it("terminates the worker on unmount", async () => {
    const seen: { engine?: RustEngine } = {};
    mount(seen);
    await vi.waitFor(() => expect(seen.engine?.ready).toBe(true));
    act(() => render(null, root as HTMLElement));
    expect(workers[0]?.terminated).toBe(true);
    await expect(seen.engine!.searchBatch({ term: "a", limit: 1 })).rejects.toThrow("not mounted");
  });
});
