/** Message protocol between the UI and the Rust engine worker, and the worker's request handler. */
import type { SearchHit, SearchQuery } from "engine";

export type { SearchHit, SearchQuery };

export type WorkerRequest =
  | { id: number; type: "INIT" }
  | { id: number; type: "INGEST"; buffer: Uint8Array }
  | { id: number; type: "SEARCH"; query: SearchQuery };

export type WorkerResponse =
  | { id: number; ok: true; type: "INIT" }
  | { id: number; ok: true; type: "INGEST"; count: number }
  | { id: number; ok: true; type: "SEARCH"; hits: SearchHit[]; elapsedMicros: number }
  | { id: number; ok: false; error: string };

/** The part of the wasm `Engine` the worker uses. */
export interface EngineLike {
  ingestBuffer(raw: Uint8Array): number;
  searchBatch(query: SearchQuery): SearchHit[];
}

/**
 * One handler per worker. `load` runs once, on the first INIT, and must resolve to a ready engine.
 * Every request gets exactly one response with the same id, success or error.
 */
export function createEngineHandler(load: () => Promise<EngineLike>) {
  let engine: EngineLike | null = null;
  let loading: Promise<EngineLike> | null = null;

  return async (msg: WorkerRequest): Promise<WorkerResponse> => {
    try {
      if (msg.type === "INIT") {
        loading ??= load();
        engine = await loading;
        return { id: msg.id, ok: true, type: "INIT" };
      }
      if (!engine) throw new Error("Engine not initialized. Send INIT before other requests.");
      if (msg.type === "INGEST") {
        return { id: msg.id, ok: true, type: "INGEST", count: engine.ingestBuffer(msg.buffer) };
      }
      const t0 = performance.now();
      const hits = engine.searchBatch(msg.query);
      const elapsedMicros = Math.round((performance.now() - t0) * 1000);
      return { id: msg.id, ok: true, type: "SEARCH", hits, elapsedMicros };
    } catch (err) {
      return { id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };
}
