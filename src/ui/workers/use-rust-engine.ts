import { useEffect, useRef, useState } from "preact/hooks";
import { createEngineClient, type EngineClient } from "./engine-client.ts";

export type RustEngine = Pick<EngineClient, "ingestBuffer" | "searchBatch"> & { ready: boolean; error: string | null };

/**
 * Starts the engine worker when the component mounts and stops it on unmount, so the worker
 * and the .wasm are fetched only while the host UI (the palette) is open.
 */
export function useRustEngine(): RustEngine {
  const clientRef = useRef<EngineClient | null>(null);
  const [state, setState] = useState<{ ready: boolean; error: string | null }>({ ready: false, error: null });

  useEffect(() => {
    // The literal `new URL(..., import.meta.url)` is what lets Vite bundle the worker.
    const worker = new Worker(new URL("./engine.worker.ts", import.meta.url), { type: "module" });
    const client = createEngineClient(worker);
    clientRef.current = client;
    client.ready.then(
      () => setState({ ready: true, error: null }),
      (err: unknown) => setState({ ready: false, error: err instanceof Error ? err.message : String(err) })
    );
    return () => {
      clientRef.current = null;
      client.dispose();
    };
  }, []);

  // Stable across renders: they read the ref when called.
  const api = useRef<Pick<EngineClient, "ingestBuffer" | "searchBatch">>({
    async ingestBuffer(buffer) {
      if (!clientRef.current) throw new Error("Engine worker is not mounted");
      return clientRef.current.ingestBuffer(buffer);
    },
    async searchBatch(query) {
      if (!clientRef.current) throw new Error("Engine worker is not mounted");
      return clientRef.current.searchBatch(query);
    }
  });
  return { ...api.current, ...state };
}
