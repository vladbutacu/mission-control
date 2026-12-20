import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { importProjectMemory } from "../../src/memory/project-import.ts";

const [, , root, tools, phase] = process.argv;
if (!root || !tools || !phase) throw Error("Missing import fixture");
const destinations = ["alpha", "beta"].map((project, index) => ({
  path: join(root, "..", project + ".db"),
  key: Buffer.alloc(32, index + 1),
  create: true,
  deletionGeneration: 4,
  scope: { domain: "project" as const, generation: 3, store: project, project },
}));
if (phase === "interrupt") {
  const link = fs.link;
  fs.link = async (from, to) => {
    await link(from, to);
    if (to === destinations[1]!.path) process.exit(72);
  };
  syncBuiltinESMExports();
}
const result = await importProjectMemory({ root, destinations, tools: JSON.parse(tools) });
console.log(JSON.stringify(result));
