/* global process */
const original = globalThis.fetch;
globalThis.fetch = (url, options) => original(typeof url === "string" && url.startsWith("https://registry.npmjs.org/")
  ? process.env.MC_REGISTRY + "/latest" : url, options);
if (process.argv[1]?.endsWith("update-prepare.mjs") && process.argv[2] === "--build-supervisor") {
  const timer = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => timer(fn, delay > 100000 ? 10000 : delay, ...args);
}
