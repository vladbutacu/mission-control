import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";

export function requireCheck(ok, message) {
  if (!ok) throw Error(message);
}

export const digest = (value) => createHash("sha256").update(value).digest("hex");
export const isDigest = (value) => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

export function readFile(root, path, limit = 16 * 1024 * 1024) {
  const parts = path.split("/");
  requireCheck(parts.length <= 64 && path.length <= 4096 && !/[\x00-\x1f\\]/.test(path), "Invalid relative path");
  let file = root;
  for (const part of parts) {
    requireCheck(part && part !== "." && part !== "..", "Expected a path below the evidence root");
    file = join(file, part);
    requireCheck(!lstatSync(file).isSymbolicLink(), "Symlinks are not allowed");
  }
  const stat = lstatSync(file);
  requireCheck(stat.isFile() && stat.size <= limit, "Expected a bounded regular file");
  return readFileSync(file);
}

export function freeze(root, paths) {
  requireCheck(paths.length > 0 && paths.length <= 1024, "Expected 1 to 1024 files");
  requireCheck(new Set(paths).size === paths.length, "Duplicate manifest path");
  let remaining = 128 * 1024 * 1024;
  return paths
    .map((path) => {
      const bytes = readFile(root, path, Math.min(remaining, 32 * 1024 * 1024));
      remaining -= bytes.length;
      return digest(bytes) + "  " + path + "\n";
    })
    .join("");
}

export function verify(root, manifest, pin) {
  requireCheck(isDigest(pin) && digest(manifest) === pin, "Manifest digest mismatch");
  const rows = manifest.replace(/\n$/, "").split("\n");
  const paths = rows.map((row) => {
    requireCheck(isDigest(row.slice(0, 64)) && row.slice(64, 66) === "  ", "Malformed SHA-256 manifest");
    return row.slice(66);
  });
  const actual = freeze(root, paths).split("\n");
  rows.forEach((row, i) => requireCheck(row === actual[i], "File digest mismatch at row " + (i + 1)));
  return paths.length;
}
