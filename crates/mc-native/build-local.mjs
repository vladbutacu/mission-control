// Local dev build only: compile the native module and copy it to target/native/mc-native.node.
// `target/` is git-ignored and outside package.json "files", so `npm pack` never ships it.
// Then run the server with MC_NATIVE_HISTORY=1 MC_NATIVE_HISTORY_PATH=<that file>.
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "../..");
const cargo = spawnSync("cargo", ["build", "--release", "--locked", "-p", "mc-native"], { cwd: root, stdio: "inherit" });
if (cargo.error) console.error(`cannot run cargo: ${cargo.error.message}. Install Rust from https://rustup.rs.`);
if (cargo.status !== 0) process.exit(cargo.status ?? 1);

const built = { win32: "mc_native.dll", darwin: "libmc_native.dylib" }[process.platform] ?? "libmc_native.so";
const out = path.join(root, "target/native/mc-native.node");
mkdirSync(path.dirname(out), { recursive: true });
copyFileSync(path.join(root, "target/release", built), out);
console.log(`native module: ${out}`);
