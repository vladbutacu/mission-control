#!/usr/bin/env node
import { readFileSync } from "node:fs";

const { engines } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
const minimum = engines.node.slice(2);
const actual = process.versions.node.split(".").map(Number);
for (const [index, required] of minimum.split(".").map(Number).entries()) {
  if (actual[index] > required) break;
  if (actual[index] < required) {
    console.error(`Mission Control needs Node ${minimum} or newer (you have ${process.versions.node}).`);
    process.exit(1);
  }
}
