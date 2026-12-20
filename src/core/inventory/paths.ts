import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = process.env["HARNESS_PACKAGE_ROOT"] ??
  path.resolve(here, path.basename(here) === "dist" ? ".." : "../../..");

export function packageRoot(): string {
  return PACKAGE_ROOT;
}
