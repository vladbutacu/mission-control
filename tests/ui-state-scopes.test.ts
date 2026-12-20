import { afterEach, expect, it, vi } from "vitest";

vi.mock("@ui/features/runs/tail/poll.js", () => ({ pollActiveTails: vi.fn() }));

class Stream extends EventTarget {
  static instances: Stream[] = [];
  constructor() {
    super();
    Stream.instances.push(this);
  }
  close() {}
  send(scopes: unknown) {
    this.dispatchEvent(new MessageEvent("state-changed", { data: JSON.stringify({ scopes }) }));
  }
}

afterEach(() => {
  Stream.instances = [];
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.resetModules();
});

async function start() {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
  vi.stubGlobal("window", globalThis);
  vi.stubGlobal("document", new EventTarget());
  const { connectStateEvents } = await import("../src/ui/data/events.ts");
  const changed = vi.fn();
  connectStateEvents(changed);
  const stream = Stream.instances[0]!;
  stream.dispatchEvent(new Event("open"));
  return { stream, changed };
}

it("ignores late changes from a disconnected stream and resyncs once on reopen", async () => {
  const { stream, changed } = await start();
  stream.dispatchEvent(new Event("error"));
  stream.send(["tasks"]);
  expect(changed).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1000);
  Stream.instances[1]!.dispatchEvent(new Event("open"));
  expect(changed.mock.calls).toEqual([[["all"]]]);
});

it("filters unknown events without turning them into a full refresh", async () => {
  const { stream, changed } = await start();
  stream.send(["unexpected"]);
  stream.send(null);
  stream.send([]);
  stream.dispatchEvent(new MessageEvent("state-changed", { data: "{" }));
  stream.send(["memory", "unexpected", "task:id:activity"]);
  expect(changed.mock.calls).toEqual([[["memory", "task:id:activity"]]]);
});
