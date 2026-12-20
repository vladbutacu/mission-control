import { existsSync, readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// Only upgrade detection and removal of known generated outputs may identify the retired client.
const previous = new Map([
  ["src/mcp/retired-client.ts", ['"gbrain"']],
  ["scripts/build-server.mjs", ['"gbrain-server.js"', '"gbrain-server.js.map"']]
]);

function retiredReferences() {
  const directories = ["bin", "src", "scripts", "skills", "workflows", "kernel", "docs", "tests/evals/cases", "tests/evals/fixtures"];
  const files = directories.flatMap(dir => readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter(name => /\.(?:[cm]?js|tsx?|md|json|ya?ml|txt)$/.test(name))
    .map(name => dir + "/" + name.replaceAll("\\", "/")));
  const matches: string[] = [];
  for (const file of [...files, "README.md", "knip.json", "package.json"]) {
    if (/\bgbrain/i.test(file)) matches.push(file);
    let source = readFileSync(file, "utf8");
    for (const literal of previous.get(file) ?? []) source = source.replace(literal, "");
    if (/gbrain|harness wiki|wiki pages?/i.test(source)) matches.push(file);
  }
  return matches;
}

describe("Mission Control memory distribution", () => {
  it("ships one coding server entry and retires the previous launcher", () => {
    expect(existsSync("src/mcp/gbrain-server.ts")).toBe(false);
    expect(existsSync("src/mcp/mission-control-server.ts")).toBe(true);
    expect(existsSync("src/mcp/launcher-gbrain.ts")).toBe(false);
    expect(existsSync("src/mcp/launcher-mission-control.ts")).toBe(true);
  });

  it("keeps historical identifiers out of active code and shipped guidance", () => {
    expect(retiredReferences()).toEqual([]);
  });
});
