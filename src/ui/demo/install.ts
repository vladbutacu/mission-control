import type { RunEvent } from "@harness/core/runs/events.ts";
import type { DemoBackend } from "./backend/backend.js";
import { runEvents } from "./backend/run-script.js";

/**
 * Put the in-browser backend where the app expects the server: `fetch("/api/...")`
 * and `EventSource("/api/...")`. Nothing is sent over the network for those paths.
 * Anything else (for example fonts) still uses the real `fetch`.
 */
export function installDemoBackend(backend: DemoBackend, target: typeof globalThis = globalThis): void {
  const realFetch = target.fetch.bind(target);

  target.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : null;
    const url = new URL(request?.url ?? String(input), target.location.href);
    if (url.origin !== target.location.origin || !url.pathname.startsWith("/api/")) return realFetch(input, init);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const raw = typeof init?.body === "string" ? init.body : "";
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = null;
      }
    }
    const result = backend.handle({ method, path: url.pathname, query: url.searchParams, body });
    if (result.text !== undefined) {
      return new Response(result.text, { status: result.status, headers: { "content-type": "text/markdown; charset=utf-8" } });
    }
    const headers = new Headers({ "content-type": "application/json" });
    if (url.pathname === "/api/state/shell") headers.set("X-Sam-Viewer-Origin", url.origin);
    return new Response(JSON.stringify(result.json ?? {}), { status: result.status, headers });
  };

  target.EventSource = class DemoEventSource extends EventTarget {
    static readonly CONNECTING = 0;
    static readonly OPEN = 1;
    static readonly CLOSED = 2;
    readonly CONNECTING = 0;
    readonly OPEN = 1;
    readonly CLOSED = 2;
    readyState = 0;
    readonly url: string;
    readonly withCredentials = false;
    onopen: ((this: EventSource, ev: Event) => unknown) | null = null;
    onmessage: ((this: EventSource, ev: MessageEvent) => unknown) | null = null;
    onerror: ((this: EventSource, ev: Event) => unknown) | null = null;
    private readonly stops: Array<() => void> = [];

    constructor(url: string | URL) {
      super();
      this.url = String(url);
      const path = new URL(this.url, target.location.href).pathname;
      const timer = setTimeout(() => {
        this.readyState = 1;
        this.dispatchEvent(new Event("open"));
        if (path === "/api/events") {
          this.stops.push(backend.subscribe((scopes) => this.emit("state-changed", { scopes })));
        } else {
          const runId = /^\/api\/runs\/([^/]+)\/events$/.exec(path)?.[1];
          if (runId) this.replay(decodeURIComponent(runId));
        }
      }, 0);
      this.stops.push(() => clearTimeout(timer));
    }

    private emit(type: string, data: unknown): void {
      if (this.readyState === 2) return;
      this.dispatchEvent(new MessageEvent(type, { data: JSON.stringify(data) }));
    }

    /** Past events at once, then the rest of the script a few seconds apart, so a live run keeps moving. */
    private replay(runId: string): void {
      const start = backend.runStart(runId);
      if (start === undefined) return;
      const running = backend.snapshot().runs.find((r) => r.id === runId)?.status === "running";
      const { past, rest } = runEvents(runId, running, start, backend.now());
      past.forEach((event) => this.emit("run-event", event));
      let seq = past.length;
      const timer = setInterval(() => {
        const beat = rest.shift();
        if (!beat) return clearInterval(timer);
        seq += 1;
        const event: RunEvent = { ...beat, seq, at: new Date(backend.now()).toISOString() };
        this.emit("run-event", event);
      }, 4000);
      this.stops.push(() => clearInterval(timer));
    }

    close(): void {
      this.readyState = 2;
      for (const stop of this.stops.splice(0)) stop();
    }
  } as unknown as typeof EventSource;
}
