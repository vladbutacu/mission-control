import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { withProjectNotes } from "../../src/memory/project-store.ts";

const [, , path, phase] = process.argv;
if (!path || (phase !== "before" && phase !== "after")) throw Error("Missing fixture arguments");
const link = fs.link;
fs.link = async (from, to) => {
  if (to === path && phase === "before") process.exit(71);
  await link(from, to);
  if (to === path && phase === "after") process.exit(72);
};
syncBuiltinESMExports();
await withProjectNotes({
  path, key: Buffer.alloc(32, 7), create: true, deletionGeneration: 3,
  scope: { domain: "project", store: "alpha", project: "canary-project", generation: 1 },
}, () => { throw Error("Missed interruption"); });
