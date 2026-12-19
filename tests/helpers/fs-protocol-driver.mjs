// TypeScript driver for the fs protocol conformance suite (docs/specs/fs-protocol.md).
//
// One call = one process: `node fs-protocol-driver.mjs <command>`, JSON args on stdin (argv is too small for big records).
// stdout is one JSON line: {"ok":true,"result":...} or {"ok":false,"error":"..."} (exit 1).
//
// Commands: withLock, writeJson, update, readLocked, nestedLock. Args are listed beside each handler.
// Fault injection (env, used for deterministic crash and race tests):
//   FS_PROTOCOL_HANG_LOCK_WRITE=<ready file>  stop after exclusive creation, before writing owner metadata.
//   FS_PROTOCOL_FAIL_LOCK_LINK=1         fail the first lock publication with EIO.
//   FS_PROTOCOL_HANG_RENAME=<ready file>  rename() writes the ready file, then never returns.
//   FS_PROTOCOL_GATE_RM=<gate file>       the first rm() of a *.lock writes <gate>.waiting, then waits for the gate file.
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import process from "node:process";
import { setInterval, setTimeout } from "node:timers";
import { pathToFileURL } from "node:url";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const exists = (file) => fs.access(file).then(() => true, () => false);

async function waitFor(file, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await exists(file))) {
    if (Date.now() > deadline) throw new Error(`gate timeout: ${file}`);
    await sleep(5);
  }
}

if (process.env.FS_PROTOCOL_HANG_LOCK_WRITE) {
  const ready = process.env.FS_PROTOCOL_HANG_LOCK_WRITE;
  const realWriteFile = fs.writeFile;
  fs.writeFile = async (target, data, options) => {
    if (options?.flag === "wx" && typeof data === "string" && data.startsWith("{")) {
      const meta = JSON.parse(data);
      if (meta.pid === process.pid && typeof meta.acquiredAt === "number" && typeof meta.owner === "string") {
        const handle = await fs.open(target, "wx");
        try {
          await realWriteFile(ready, "ready");
          setInterval(() => {}, 1_000);
          await new Promise(() => {});
        } finally {
          await handle.close();
        }
      }
    }
    return realWriteFile(target, data, options);
  };
}
const publicationError = Object.assign(new Error("lock publication failed"), { code: "EIO" });
if (process.env.FS_PROTOCOL_FAIL_LOCK_LINK === "1") {
  const realLink = fs.link;
  let failed = false;
  fs.link = async (source, target) => {
    if (!failed && String(target).endsWith(".lock")) {
      failed = true;
      throw publicationError;
    }
    return realLink(source, target);
  };
}
if (process.env.FS_PROTOCOL_HANG_RENAME) {
  const ready = process.env.FS_PROTOCOL_HANG_RENAME;
  fs.rename = async () => {
    await fs.writeFile(ready, "ready");
    setInterval(() => {}, 1_000); // keep the event loop alive until the parent kills us
    await new Promise(() => {});
  };
}
if (process.env.FS_PROTOCOL_GATE_RM) {
  const gate = process.env.FS_PROTOCOL_GATE_RM;
  const realRm = fs.rm;
  let gated = false;
  fs.rm = async (target, ...rest) => {
    if (!gated && String(target).endsWith(".lock")) {
      gated = true;
      await fs.writeFile(`${gate}.waiting`, "waiting");
      await waitFor(gate);
    }
    return realRm(target, ...rest);
  };
}
syncBuiltinESMExports();

const fsModule = await import(pathToFileURL(path.resolve(import.meta.dirname, "../../src/core/infra/fs.ts")).href);
const { withFileLock, writeJsonFile, updateJsonFileWithCommit, readJsonFileLocked } = fsModule;

// Stable error codes (docs/specs/fs-protocol.md, Error codes). Messages are TS text; the suite never matches them.
function codeOf(error) {
  const message = error instanceof Error ? error.message : String(error);
  if (message.startsWith("Timed out acquiring lock")) return "LOCK_TIMEOUT";
  if (message.startsWith("Path must stay inside")) return "PATH_OUTSIDE_ROOT";
  if (error === publicationError || message === "injected failure") return "INJECTED_FAILURE";
  return "IO_ERROR";
}

const [command] = process.argv.slice(2);
let rawArgs = "";
process.stdin.setEncoding("utf8");
for await (const chunk of process.stdin) rawArgs += chunk;
const args = JSON.parse(rawArgs || "{}");

const handlers = {
  // {root, file, holdMs?, readyFile?, gateFile?, logFile?, lockOptions?}
  // Holds the lock until holdMs passes or gateFile appears. Appends "enter <pid>" / "exit <pid>" to logFile.
  async withLock() {
    await withFileLock(args.root, args.file, async () => {
      if (args.logFile) await fs.appendFile(args.logFile, `enter ${process.pid}\n`);
      if (args.readyFile) await fs.writeFile(args.readyFile, "ready");
      if (args.gateFile) await waitFor(args.gateFile);
      else if (args.holdMs) await sleep(args.holdMs);
      if (args.logFile) await fs.appendFile(args.logFile, `exit ${process.pid}\n`);
    }, args.lockOptions);
  },
  // {root, file, fallback?, holdMs?, gateFile?, readyFile?}  readJsonFileLocked: hold the lock while reading.
  async readLocked() {
    return readJsonFileLocked(args.root, args.file, args.fallback ?? {}, async (current) => {
      if (args.readyFile) await fs.writeFile(args.readyFile, "ready");
      if (args.gateFile) await waitFor(args.gateFile);
      else if (args.holdMs) await sleep(args.holdMs);
      return current;
    });
  },
  // {root, file, lockOptions?}  Ask for the lock again while holding it. Must fail with LOCK_TIMEOUT.
  async nestedLock() {
    await withFileLock(args.root, args.file, () => withFileLock(args.root, args.file, () => undefined, args.lockOptions));
  },
  // {root, file, data, repeat?}  repeat n: write data with its "i" field set to 0..n-1.
  async writeJson() {
    for (let i = 0; i < (args.repeat ?? 1); i++) {
      await writeJsonFile(args.root, args.file, args.repeat ? { ...args.data, i } : args.data);
    }
  },
  // {root, file, fallback, key, repeat?, holdMs?, readyFile?, afterCommitLog?, lockOptions?}
  // Each round: current[key] = (current[key] ?? 0) + 1. holdMs/readyFile run inside the updater.
  async update() {
    let last;
    for (let i = 0; i < (args.repeat ?? 1); i++) {
      last = await updateJsonFileWithCommit(args.root, args.file, args.fallback ?? {}, async (current) => {
        if (args.failUpdater) throw new Error("injected failure");
        if (args.readyFile) await fs.writeFile(args.readyFile, "ready");
        if (args.holdMs) await sleep(args.holdMs);
        return { ...current, [args.key]: (current[args.key] ?? 0) + 1 };
      }, async (committed) => {
        if (args.failHook) throw new Error("injected failure");
        if (!args.afterCommitLog) return;
        const onDisk = JSON.parse(await fs.readFile(path.join(args.root, args.file), "utf8"));
        const lockHeld = await exists(path.join(args.root, `${args.file}.lock`));
        await fs.appendFile(args.afterCommitLog, `${JSON.stringify({ committed, onDisk, lockHeld })}\n`);
      }, args.lockOptions);
    }
    return last;
  }
};

try {
  const result = await handlers[command]();
  process.stdout.write(`${JSON.stringify({ ok: true, result: result ?? null })}\n`);
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error), code: codeOf(error) })}\n`);
  process.exitCode = 1;
}
