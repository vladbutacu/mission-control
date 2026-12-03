// Builds engine/ to engine/pkg (gitignored) with the `wasm` Cargo profile, for Vite to import.
// A script instead of an inline `RUSTFLAGS=... wasm-pack` so it also runs under Windows cmd.
// Usage: node scripts/build-wasm.mjs [--simd]
import { spawnSync } from "node:child_process";

const env = { ...process.env };
if (process.argv.includes("--simd")) {
  env.RUSTFLAGS = `${env.RUSTFLAGS ?? ""} -C target-feature=+simd128`.trim();
}

const result = spawnSync(
  "wasm-pack",
  ["build", "--target", "web", "--out-dir", "pkg", "--profile", "wasm"],
  { cwd: "engine", env, stdio: "inherit", shell: process.platform === "win32" }
);

if (result.error?.code === "ENOENT") {
  console.error("wasm-pack not found. Install Rust (https://rustup.rs), then run: cargo install wasm-pack --locked");
  process.exit(1);
}
process.exit(result.status ?? 1);
