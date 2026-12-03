import { describe, expect, it } from "vitest";
import { currentLoadResult, startLoad } from "../src/ui/shared/components/catalog-controls.tsx";

type Result = { key: string; attempt: number; status: "ready" | "error"; data: string | null };

/** Mirrors useGuardedLoad: one effect per (key, attempt), cleanup cancels the previous load. */
function harness(load: (key: string) => Promise<string | null>) {
  let key: string | null = null;
  let attempt = 0;
  let result: Result | null = null;
  let query = "";
  let cancel: (() => void) | null = null;
  const run = () => {
    cancel?.();
    cancel = key === null ? null : startLoad(key, load, (status, data) => {
      result = { key: key as string, attempt, status, data };
    });
  };
  return {
    setQuery: (q: string) => { query = q; },
    select: (next: string) => { key = next; run(); },
    retry: () => { attempt += 1; run(); },
    view: () => currentLoadResult(result, key, attempt),
    state: () => ({ query, key })
  };
}

const defer = <T,>() => {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};
const tick = () => new Promise((r) => setTimeout(r, 0));

describe("catalog controls stale guard and retry", () => {
  it("a failed or late load for A never shows over B", async () => {
    const a = defer<string | null>();
    const b = defer<string | null>();
    const h = harness((key) => (key === "A" ? a.promise : b.promise));
    h.select("A");
    h.select("B");
    a.reject(new Error("boom"));
    await tick();
    expect(h.view()).toBeNull(); // B still loading, A's failure ignored
    b.resolve("body B");
    await tick();
    expect(h.view()).toMatchObject({ key: "B", status: "ready", data: "body B" });
    a.resolve("late body A");
    await tick();
    expect(h.view()).toMatchObject({ key: "B", data: "body B" });
  });

  it("a late success for A after switching to B is dropped", async () => {
    const a = defer<string | null>();
    const h = harness((key) => (key === "A" ? a.promise : Promise.resolve("body B")));
    h.select("A");
    h.select("B");
    await tick();
    a.resolve("late body A");
    await tick();
    expect(h.view()).toMatchObject({ key: "B", data: "body B" });
  });

  it("retry after a failure shows content and keeps query and selection", async () => {
    let calls = 0;
    const h = harness(async () => {
      calls += 1;
      return calls === 1 ? null : "body A";
    });
    h.setQuery("agent");
    h.select("A");
    await tick();
    expect(h.view()).toMatchObject({ key: "A", status: "error" });
    h.retry();
    expect(h.view()).toBeNull(); // loading again, old failure not shown
    await tick();
    expect(h.view()).toMatchObject({ key: "A", status: "ready", data: "body A" });
    expect(h.state()).toEqual({ query: "agent", key: "A" });
  });

  it("a stale retry reply for A cannot replace B", async () => {
    const retryA = defer<string | null>();
    let aCalls = 0;
    const h = harness((key) => {
      if (key === "B") return Promise.resolve("body B");
      aCalls += 1;
      return aCalls === 1 ? Promise.reject(new Error("x")) : retryA.promise;
    });
    h.select("A");
    await tick();
    h.retry();
    h.select("B");
    await tick();
    retryA.resolve("A after retry");
    await tick();
    expect(h.view()).toMatchObject({ key: "B", data: "body B" });
  });
});
