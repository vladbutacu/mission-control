/** Hosts the Rust engine (.wasm) off the main thread. The wasm loads on the first INIT only. */
import init, { Engine } from "engine";
import { createEngineHandler, type WorkerRequest } from "./engine-protocol.ts";

const handle = createEngineHandler(async () => {
  await init();
  return new Engine();
});

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  void handle(event.data).then((res) => self.postMessage(res));
};
