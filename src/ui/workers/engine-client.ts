/* global Transferable */
/** Promise client for the engine worker: one correlation id per request. No framework code. */
import type { SearchHit, SearchQuery, WorkerRequest, WorkerResponse } from "./engine-protocol.ts";

/** The slice of `Worker` the client needs, so tests can supply a fake. */
export interface WorkerLike {
  onmessage: ((event: MessageEvent<WorkerResponse>) => void) | null;
  onerror: ((event: ErrorEvent) => void) | null;
  postMessage(message: WorkerRequest, transfer: Transferable[]): void;
  terminate(): void;
}

export interface EngineClient {
  /** Resolves after INIT. Rejects if the worker or wasm fails to load. */
  ready: Promise<void>;
  ingestBuffer(buffer: Uint8Array): Promise<number>;
  searchBatch(query: SearchQuery): Promise<{ hits: SearchHit[]; elapsedMicros: number }>;
  dispose(): void;
}

type Pending = { resolve: (res: WorkerResponse) => void; reject: (err: Error) => void };
type Payload = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, "id"> : never) : never;

export function createEngineClient(worker: WorkerLike): EngineClient {
  let nextId = 1;
  let closed: Error | null = null;
  const pending = new Map<number, Pending>();

  const failAll = (err: Error): void => {
    closed ??= err;
    for (const p of pending.values()) p.reject(err);
    pending.clear();
  };

  worker.onmessage = (event) => {
    const res = event.data;
    const p = pending.get(res.id);
    if (!p) return;
    pending.delete(res.id);
    if (res.ok) p.resolve(res);
    else p.reject(new Error(res.error));
  };
  worker.onerror = (event) => failAll(new Error(event.message || "Engine worker failed"));

  const send = <T extends WorkerResponse>(payload: Payload, transfer: Transferable[] = []): Promise<T> => {
    if (closed) return Promise.reject(closed);
    return new Promise<T>((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve: resolve as (res: WorkerResponse) => void, reject });
      worker.postMessage({ ...payload, id } as WorkerRequest, transfer);
    });
  };

  const ready = send({ type: "INIT" }).then(() => undefined);
  // The caller reads `ready`; this keeps a failed load from also logging an unhandled rejection.
  ready.catch(() => undefined);

  return {
    ready,
    async ingestBuffer(buffer) {
      await ready;
      // Transferring skips the postMessage clone. The worker's wasm call still copies the bytes
      // into Wasm memory, so this is one copy, not zero.
      const res = await send<Extract<WorkerResponse, { type: "INGEST" }>>({ type: "INGEST", buffer }, [
        buffer.buffer
      ]);
      return res.count;
    },
    async searchBatch(query) {
      await ready;
      const res = await send<Extract<WorkerResponse, { type: "SEARCH" }>>({ type: "SEARCH", query });
      return { hits: res.hits, elapsedMicros: res.elapsedMicros };
    },
    dispose() {
      failAll(new Error("Engine worker disposed"));
      worker.terminate();
    }
  };
}
