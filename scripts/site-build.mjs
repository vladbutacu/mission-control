/**
 * Build the GitHub Pages site into _site/: the home page at the root, the docs
 * (VitePress) at /docs/ and the demo (the real UI with a fake backend) at /demo/.
 *
 * SITE_BASE sets the public path (default /mission-control/). Use SITE_BASE=/ to
 * serve _site/ from a local static server.
 */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "_site");
const run = (args) => execFileSync("npx", args, { cwd: root, stdio: "inherit", env: process.env });

rmSync(out, { recursive: true, force: true });
run(["vitepress", "build", "site"]);
cpSync(path.join(root, "site/home"), out, { recursive: true });
copyFileSync(path.join(root, "src/ui/public/mission-control.svg"), path.join(out, "mission-control.svg"));
run(["vite", "build", "-c", "vite.config.demo.ts"]);
writeFileSync(path.join(out, ".nojekyll"), "");
