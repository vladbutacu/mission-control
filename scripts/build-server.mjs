// Bundles the server and Mission Control MCP to self-contained ESM JavaScript in
// dist/. Bundling (not per-file transpile) is required because Node disables type
// stripping inside node_modules, so the published package must ship plain JS. Runtime
// dependencies stay external. Bundle A2UI so npm consumers use our pinned Zod.
import manifest from "../package.json" with { type: "json" };
import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import console from "node:console";
import { readdir, rm } from "node:fs/promises";
import process from "node:process";

// Only the publisher's public Desktop client ID belongs in the distributed package.
const googleClientId = process.env.HARNESS_GOOGLE_CLIENT_ID?.trim();
if (googleClientId && !/^[\w-]+\.apps\.googleusercontent\.com$/.test(googleClientId)) {
  throw new Error("HARNESS_GOOGLE_CLIENT_ID must be a public Google Desktop client ID.");
}

const result = await build({
  metafile: true,
  define: googleClientId ? { "process.env.HARNESS_GOOGLE_CLIENT_ID": JSON.stringify(googleClientId) } : {},
  entryPoints: {
    server: fileURLToPath(new URL("./server-entry.mjs", import.meta.url)),
    "server-main": "src/server/index.ts",
    "review-worker": "src/core/baseline/review-worker.ts",
    "advisory-worker": "src/assistant/service/advisory-worker.ts",
    "advisory-service": "src/assistant/service/supervisor.ts",
    "mission-control-server": "src/mcp/mission-control-server.ts"
  },
  bundle: true,
  splitting: true,
  chunkNames: "chunk-[hash]",
  format: "esm",
  platform: "node",
  target: "node20",
  external: Object.keys(manifest.dependencies),
  // A2UI and its catalog schemas need the compatibility API in the patched Zod package.
  plugins: [{
    name: "a2ui-zod",
    setup(builder) {
      builder.onResolve({ filter: /^zod$/ }, () => ({ path: "zod/v3", external: true }));
    }
  }],
  outdir: "dist",
  sourcemap: true,
  logLevel: "info"
});

// npm packs dist, including any hashed chunks left over from earlier builds.
const retiredOutputs = new Set(["gbrain-server.js", "gbrain-server.js.map"]);
// Older builds named dynamic imports after their source file.
const generatedPrefixes = new Set([
  "chunk", "error-ledger", "fs", "launcher", "processor", "registry", "runs",
  "sessions", "settings", "skill-categories", "skills-catalog", "stage-agents"
]);
const outputs = new Set(Object.keys(result.metafile.outputs));
for (const name of await readdir("dist")) {
  const hash = /^(.+)-[A-Z0-9]{8}\.js(?:\.map)?$/.exec(name);
  const generated = hash && generatedPrefixes.has(hash[1]);
  if ((retiredOutputs.has(name) || generated) && !outputs.has("dist/" + name)) {
    await rm("dist/" + name, { force: true });
  }
}

console.log("Bundled server + mission-control-server -> dist");
