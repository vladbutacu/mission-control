// Bundles the server and the gbrain MCP server to self-contained ESM JavaScript in
// dist/. Bundling (not per-file transpile) is required because Node disables type
// stripping inside node_modules, so the published package must ship plain JS. Node
// builtins and node_modules packages (express, marked, yaml, ...) stay external.
import { build } from "esbuild";
import { readdir, rm } from "node:fs/promises";

const result = await build({
  metafile: true,
  entryPoints: {
    server: "src/server/index.ts",
    "review-worker": "src/core/baseline/review-worker.ts",
    "gbrain-server": "src/mcp/gbrain-server.ts"
  },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "node",
  target: "node20",
  packages: "external",
  outdir: "dist",
  sourcemap: true,
  logLevel: "info"
});

// npm packs dist, including any hashed chunks left over from earlier builds.
const outputs = new Set(Object.keys(result.metafile.outputs));
for (const name of await readdir("dist")) {
  if (/^chunk-[A-Z0-9]{8}\.js(?:\.map)?$/.test(name) && !outputs.has("dist/" + name)) {
    await rm("dist/" + name, { force: true });
  }
}

console.log("Bundled server + gbrain-server -> dist");
