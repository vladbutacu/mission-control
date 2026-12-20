import { basename, dirname } from "node:path";
import { digest, freeze, readFile, verify } from "./manifest.mjs";
import { loadRun } from "./run.mjs";

const [mode, root, ...args] = process.argv.slice(2);
try {
  if (mode === "freeze" && root && args.length) {
    const manifest = freeze(root, args);
    process.stdout.write(manifest);
    console.error("Manifest SHA-256:", digest(manifest));
  } else if (mode === "check" && root && args.length === 2) {
    const [file, pin] = args;
    const manifest = readFile(dirname(file), basename(file), 5 * 1024 * 1024).toString("utf8");
    console.log(verify(root, manifest, pin), "files verified");
  } else if (mode === "run" && root && args.length <= 2) {
    const run = loadRun(root, args[0], args[1]);
    console.log(
      JSON.stringify({
        id: run.id,
        pin: run.pin,
        expectedPinSupplied: !!args.length,
        attempts: run.attempts.length,
      }),
    );
  } else {
    console.error(
      "Usage: freeze ROOT FILE... | check ROOT MANIFEST SHA256 | run DIRECTORY [PROGRAM_SHA256 [PARENT]]",
    );
    process.exitCode = 2;
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
