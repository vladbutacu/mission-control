import { switchProjectMemory } from "../../src/memory/project-cutover.ts";

const [, , root, approval, stop] = process.argv;
if (!root || !approval || !stop) throw Error("Expected disposable fixture arguments.");
await switchProjectMemory(root, approval, point => {
  if (point === stop) process.exit(72);
});
