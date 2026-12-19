import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("installs server imports and encrypted storage when optional dependencies are omitted", () => {
  const manifest = JSON.parse(readFileSync("package.json", "utf8"));
  const lock = JSON.parse(readFileSync("package-lock.json", "utf8"));
  for (const name of ["@earendil-works/pi-agent-core", "@journeyapps/sqlcipher"]) {
    expect(manifest.dependencies[name]).toBeTruthy();
    expect(lock.packages[""].dependencies[name]).toBe(manifest.dependencies[name]);
    expect(lock.packages["node_modules/" + name].optional).toBeFalsy();
  }
});
