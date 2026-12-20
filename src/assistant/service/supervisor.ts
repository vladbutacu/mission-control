import { checkedHealth, validEnvelope } from "./health.ts";
import type { Correlation, DecisionChoice } from "./memory/correlations.ts";
import type { Delivery } from "./memory/attention.ts";
import { reviewArguments, type ReviewOptions } from "./review-clock.ts";
import type { ReviewedChange, ReviewImpact } from "./review-options.ts";
import type { Advisory, Suggestion, Topic } from "./memory/advisory.ts";
import { exact } from "../../memory/engine.ts";
import type { SyncInput, SyncResult } from "./google-batch.ts";
import { validateGoogle, type GoogleRequest, type GoogleResult } from "./google.ts";
import type { Change, Lease, Source } from "./lifecycle.ts";
import { identity } from "./memory/keys.ts";
import type { Command, Enrollment, Result } from "./memory/contract.ts";
import type { RecordInput, RecordResult } from "./memory/records.ts";
import { encodeKeys } from "./memory/keys.ts";
import { spawn } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { incompatible, locked, protocol, validateChange, type Advice, type Reply, type Request, type SyntheticChange, type ViewerSnapshot, type WorkerHealth, type WorkerMessage } from "./protocol.ts";

type Options = { syntheticGoogle?: true; followUps?: ReviewOptions; enabled: true; root: string; key: Buffer;
  create: boolean; enrollments?: readonly Enrollment[] };

const profile = `(version 1)
(allow default)
(deny network*)
(deny process-fork)
(deny file-read-data (subpath "/Users") (subpath "/private/tmp") (subpath "/private/var/folders") (subpath "/Volumes"))
(allow file-read-data (subpath (param "STATE")) (subpath (param "MODULES"))
  (subpath (param "PROGRAM")) (literal (param "PACKAGE")))
(deny file-write*)
(allow file-write* (subpath (param "STATE")) (literal "/dev/null"))`;

async function checkRoot(root: string, create: boolean, enrolled: boolean) {
  if (!/^mc-advisory-[a-zA-Z0-9]{6}$/.test(basename(root)) ||
      dirname(root) !== await realpath(tmpdir()) || await realpath(root) !== root) throw Error(locked);
  const info = await lstat(root);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o777) !== 0o700) throw Error(locked);
  for (const name of await readdir(root)) {
    const file = await lstat(join(root, name));
    if (create || (!enrolled && name.startsWith("memory-")) || !/^(owner|advice|memory-[a-f0-9]{64})\.db(-journal)?$/.test(name) ||
        !file.isFile() || file.uid !== info.uid || file.nlink !== 1 || (file.mode & 0o077)) throw Error(locked);
  }
}

export async function startAdvisoryService(options: Options) {
  try {
    return await launch(options);
  } catch (error) {
    throw Object.assign(Error(error instanceof Error && error.message === incompatible ? incompatible : locked),
      { status: "blocked" as const });
  }
}

function boundedBatch(request: SyncInput): SyncInput {
  const { scope, epoch, resource } = request;
  identity(scope);
  validateGoogle({ scope, epoch, deadlineMs: 1000, ...(resource === "mailbox"
    ? { operation: "messages.list", resource } as const : { operation: "events.list", resource } as const) });
  const failure = { scope: { ...scope }, epoch, resource, pages: [], advice: [] };
  try {
    const input = structuredClone(request);
    const snapshot = JSON.stringify(input, (_, value) => {
      if (value === undefined || (typeof value === "number" && !Number.isSafeInteger(value))) throw Error(locked);
      return value;
    });
    if (Buffer.byteLength(snapshot) <= 1024 * 1024) return input;
  } catch {
    // Preserve only the lease so the worker can fence the affected source.
  }
  return failure;
}

async function launch(options: Options) {
  const { root, create, key } = options;
  if (process.platform !== "darwin" || options.enabled !== true || typeof create !== "boolean" ||
      !Buffer.isBuffer(key) || key.length !== 32 ||
      (options.syntheticGoogle !== undefined && (options.syntheticGoogle !== true || options.enrollments?.length !== 1)) ||
      (options.followUps !== undefined && !options.enrollments?.length) ||
      Object.keys(options).some(name => !["root", "create", "key", "enabled", "enrollments", "syntheticGoogle", "followUps"].includes(name))) throw Error(locked);
  const clock = reviewArguments(options.followUps);
  await checkRoot(root, create, !!options.enrollments?.length);
  const bytes = encodeKeys(key, options.enrollments === undefined ? [] : options.enrollments);
  const heldKeys = new Map(options.enrollments?.map(entry => [identity(entry.scope), entry.key]));
  const dir = dirname(fileURLToPath(import.meta.url));
  const source = import.meta.url.endsWith(".ts");
  const program = source ? resolve(dir, "../..") : dir;
  const child = spawn("/usr/bin/sandbox-exec", [
    "-D", "STATE=" + root, "-D", "PROGRAM=" + program,
    "-D", "PACKAGE=" + resolve(program, "../package.json"), "-D", "MODULES=" + resolve(program, "../node_modules"),
    "-p", profile, process.execPath, ...(source ? ["--experimental-strip-types"] : []),
    join(dir, source ? "advisory-worker.ts" : "advisory-worker.js"), create ? "create" : "resume",
    options.syntheticGoogle ? "synthetic-google" : "offline", ...clock,
  ], { cwd: root, env: { HOME: root, TMPDIR: root }, stdio: ["ignore", "ignore", "ignore", "ipc", "pipe"] });
  const operations = new Map<AbortController, { id: string; epoch: number }>();
  let stopping = false;
  function cancel(source?: Source) {
    if (!source) stopping = true;
    for (const [controller, lease] of operations) {
      if (!source || (identity(source.scope) === lease.id && lease.epoch < source.epoch)) controller.abort();
    }
  }
  let closed = false;
  let epoch: string | undefined;
  let retired = false;
  function retire() {
    retired = true;
    cancel();
    child.kill("SIGKILL");
  }
  let pending: ((reply: Reply) => void) | undefined;
  const exited = new Promise<void>(resolveExit => {
    child.once("close", () => {
      closed = true;
      cancel();
      pending?.({ error: locked });
      resolveExit();
    });
  });
  child.on("error", () => child.kill());
  const listeners = new Set<(event?: "erase" | "memory") => void>();
  child.on("message", (reply: WorkerMessage) => {
    if (retired || !validEnvelope(reply, heldKeys)) return retire();
    if ("erased" in reply) {
      const id = identity(reply.erased);
      if (reply.purged) heldKeys.get(id)?.fill(0);
      for (const [controller, lease] of operations) if (lease.id === id) controller.abort();
      for (const listener of listeners) listener("erase");
    } else if ("woke" in reply) {
      for (const listener of listeners) listener();
    } else if ("loss" in reply) {
      cancel(reply.loss);
      for (const listener of listeners) listener("memory");
    } else if (pending) pending(reply);
    else retire();
  });
  async function request<T>(message?: Request, allowed?: () => boolean): Promise<T> {
    if (pending || closed || (stopping && message?.action !== "stop")) throw Error("Worker busy or stopped");
    return new Promise<T>((accept, reject) => {
      const timer = setTimeout(retire, 10000);
      pending = reply => {
        if ("prepared" in reply) {
          const accepted = (message?.action === "correlate" || message?.action === "chooseDecision" ||
            (message?.action === "records" && message.input.op === "confirm") ||
            message?.action === "deliver" ||
            message?.action === "discuss" || message?.action === "clarify" || message?.action === "review" ||
            message?.action === "google" || message?.action === "syncGoogle" || message?.action === "adjustReview") && allowed?.() === true;
          child.send({ protocol, action: "acceptGoogle", accepted } satisfies Request, error => { if (error) child.kill(); });
          return;
        }
        pending = undefined;
        clearTimeout(timer);
        if ("error" in reply) reject(Error(reply.error));
        else {
          try {
            if (!message || message.action === "health" || message.action === "submit" || message.action === "read") {
              const value = message?.action === "read" ? (reply.value as ViewerSnapshot).health : reply.value;
              epoch = checkedHealth(value, epoch).epoch;
            }
            accept(reply.value as T);
          } catch (error) {
            retire();
            reject(Error(error instanceof Error && error.message === incompatible ? incompatible : locked));
          }
        }
      };
      if (message) child.send(message, error => { if (error) child.kill(); });
    });
  }
  try {
    const pipe = child.stdio[4];
    if (!pipe || !("end" in pipe)) throw Error(locked);
    pipe.on("error", () => child.kill());
    pipe.end(bytes);
    await request<WorkerHealth>();
  } catch (error) {
    child.kill();
    await exited;
    if (error instanceof Error && error.message === incompatible) throw error;
    throw Error(locked);
  } finally {
    bytes.fill(0);
  }
  let tail = Promise.resolve();
  let queued = 0;
  const changes = new Map<Change, (() => boolean) | undefined>();
  function superseded(input: SyncInput) {
    // A queued change cannot reach the worker until the active read confirms.
    for (const [change, fresh] of changes) {
      const switchCalendar = input.resource !== "mailbox" && change.action !== input.resource &&
        (change.action === "primary" || change.action === "family");
      if (change.epoch !== input.epoch ||
          !(switchCalendar || ["pause", "disconnect", "revoke"].includes(change.action))) continue;
      try {
        exact(change, "scope", "epoch", "action");
        if (identity(change.scope) === identity(input.scope) && (!fresh || fresh())) return true;
      } catch {
        // Invalid leases and expired sessions cannot interrupt another request.
      }
    }
    return false;
  }
  function enqueue<T>(message: Request, allowed?: () => boolean, waiting?: AbortSignal) {
    if (queued >= 32) return Promise.reject<T>(Error("Worker busy"));
    queued++;
    if (message.action === "change") changes.set(message.change, allowed);
    let stopWaiting: (() => void) | undefined;
    const next = tail.then(() => {
      if (stopWaiting) waiting?.removeEventListener("abort", stopWaiting);
      if (allowed && !allowed()) throw Error(locked);
      return request<T>(message, allowed);
    }).finally(() => {
      if (message.action === "change") changes.delete(message.change);
      queued--;
    });
    tail = next.then(() => {}, () => {});
    if (!waiting) return next;
    return new Promise<T>((resolve, reject) => {
      stopWaiting = () => reject(Error(locked));
      if (waiting.aborted) stopWaiting();
      else waiting.addEventListener("abort", stopWaiting, { once: true });
      next.then(resolve, reject);
    });
  }
  let mutations = 0;
  async function memory(command: Command, epoch = 0, signal?: AbortSignal): Promise<Result> {
    try {
      const snapshot = JSON.stringify(command, (_, value) => {
        if (value === undefined || (typeof value === "number" && !Number.isSafeInteger(value))) throw Error(locked);
        return value;
      });
      if (Buffer.byteLength(snapshot) > 128 * 1024) return { status: "blocked" };
      if (command.op === "write") mutations++;
      const result = await enqueue<Result>({ protocol, action: "memory", epoch, command: JSON.parse(snapshot) },
        () => !signal?.aborted);
      if (result.status === "ok" && result.op === "write") for (const listener of listeners) listener();
      return result;
    } catch {
      return { status: "blocked" };
    }
  }
  function confirmation(allowed: () => boolean) {
    const version = ++mutations;
    return () => {
      try { return version === mutations && !stopping && !changes.size && allowed() === true; }
      catch { return false; }
    };
  }
  async function guarded(message: Extract<Request, { action: "review" | "clarify" | "discuss" }>, allowed: () => boolean): Promise<Advisory> {
    const active = confirmation(allowed);
    let notify = message.action === "review";
    try {
      const result = await enqueue<Advisory>(message, active);
      if (result.status === "ready" || result.status === "clarify") notify = true;
      return result;
    } catch { return { status: "blocked" }; }
    finally { if (notify) for (const listener of listeners) listener(); }
  }
  async function decision(message: Extract<Request, { action: "correlate" | "chooseDecision" }>, allowed: () => boolean) {
    if (!options.followUps || !options.syntheticGoogle) return false;
    try {
      const serialized = JSON.stringify(message, (_, value) => {
        if (value === undefined || (typeof value === "number" && !Number.isSafeInteger(value))) throw Error(locked);
        return value;
      });
      if (Buffer.byteLength(serialized) > 32768) return false;
      const copy: typeof message = JSON.parse(serialized);
      if (copy.action === "chooseDecision") {
        exact(copy.input, "ref", "action", "requestId", ...(copy.input.action === "edit" ? ["body"] : []));
      } else if ("ref" in copy.input || "action" in copy.input || !("lease" in copy.input)) return false;
      const changed = await enqueue<boolean>(copy, confirmation(allowed));
      if (changed) for (const listener of listeners) listener();
      return changed;
    } catch { return false; }
  }
  const sources = () => enqueue<Source[]>({ protocol, action: "sources" });
  return {
    pid: child.pid!,
    exited,
    memory,
    async manage(lease: Lease, input: RecordInput, allowed: () => boolean): Promise<RecordResult> {
      try {
        const request = structuredClone({ lease, input });
        exact(request.lease, "scope", "epoch");
        if (Buffer.byteLength(JSON.stringify(request)) > 16384) return { kind: "blocked" };
        const commit = request.input.op === "confirm";
        const valid = commit ? confirmation(allowed) : () => !stopping && !changes.size && allowed() === true;
        const result = await enqueue<RecordResult>({ protocol, action: "records", ...request }, valid);
        if (result.kind === "receipt" && (result.action === "correct" || result.action === "stop")) {
          for (const listener of listeners) listener("memory");
        }
        if (!commit && !valid()) return { kind: "conflict" };
        return result;
      } catch { return { kind: "blocked" }; }
    },
    sources,
    async deliver(input: Delivery, allowed: () => boolean) {
      try {
        exact(input, "ref", "client", "step", "permission");
        if (!options.followUps || !options.syntheticGoogle || !Object.values(input).every(
          value => typeof value === "string" && value.length <= 64)) return null;
        const version = mutations;
        const current = () => {
          try { return version === mutations && !stopping && !changes.size && allowed() === true; }
          catch { return false; }
        };
        const duration = await enqueue<number | null>({ protocol, action: "deliver", input: { ...input } }, current);
        return current() ? duration : null;
      } catch { return null; }
    },
    correlate: (input: Correlation) => decision({ protocol, action: "correlate", input }, () => true),
    chooseDecision: (input: DecisionChoice, allowed: () => boolean) =>
      decision({ protocol, action: "chooseDecision", input }, allowed),
    async advanceClock(at: number) {
      if (!Number.isSafeInteger(at) || !options.followUps || options.followUps === true) return false;
      mutations++;
      const changed = await enqueue<boolean>({ protocol, action: "advanceClock", at });
      if (changed) for (const listener of listeners) listener();
      return changed;
    },
    async previewReview(ref: string, edit: "abandon" | "forget") {
      if (!options.followUps || !/^[a-f0-9]{64}$/.test(ref) || (edit !== "abandon" && edit !== "forget")) return null;
      return enqueue<ReviewImpact | null>({ protocol, action: "previewReview", ref, edit }).catch(() => null);
    },
    async adjustReview(change: ReviewedChange, allowed: () => boolean) {
      try {
        exact(change, "action", "ref", ...(change.approval !== undefined ? ["approval"] : []));
        if (change.approval !== undefined && (typeof change.approval !== "string" ||
            !/^[a-f0-9]{64}$/.test(change.approval) || (change.action !== "forget" && change.action !== "abandon"))) return false;
        if (!options.followUps || typeof change.action !== "string" || typeof change.ref !== "string" ||
            change.ref.length !== 64 || change.action.length > 16) return false;
        const changed = await enqueue<boolean>({ protocol, action: "adjustReview", change: { ...change } }, confirmation(allowed));
        if (changed) for (const listener of listeners) listener();
        return changed;
      } catch { return false; }
    },
    async suggest(input: Suggestion): Promise<Advisory> {
      try {
        const snapshot = JSON.stringify(input);
        if (Buffer.byteLength(snapshot) > 32768) return { status: "blocked" };
        mutations++;
        const result = await enqueue<Advisory>({ protocol, action: "suggest", input: JSON.parse(snapshot) });
        for (const listener of listeners) listener();
        return result;
      } catch { return { status: "blocked" }; }
    },
    async discuss(input: Suggestion, topic: Topic | null, allowed: () => boolean): Promise<Advisory> {
      try {
        const snapshot = JSON.stringify({ input, topic });
        if (Buffer.byteLength(snapshot) > 32768) return { status: "blocked" };
        const copy = JSON.parse(snapshot) as { input: Suggestion; topic: Topic | null };
        return await guarded({ protocol, action: "discuss", ...copy }, allowed);
      } catch { return { status: "blocked" }; }
    },
    async clarify(id: string, lease: Lease, allowed: () => boolean): Promise<Advisory> {
      try {
        exact(lease, "scope", "epoch");
        identity(lease.scope);
        return await guarded({ protocol, action: "clarify", id, lease: structuredClone(lease) }, allowed);
      } catch { return { status: "blocked" }; }
    },
    review(ref: string, allowed: () => boolean) {
      return guarded({ protocol, action: "review", ref }, allowed);
    },
    async syncGoogle(request: SyncInput, signal: AbortSignal): Promise<SyncResult> {
      try {
        const input = boundedBatch(request);
        mutations++;
        const expires = Date.now() + 5000;
        const waiting = AbortSignal.any([signal, AbortSignal.timeout(5000)]);
        const allowed = () => !superseded(input) && !waiting.aborted && !stopping && Date.now() < expires;
        return await enqueue<SyncResult>({ protocol, action: "syncGoogle", input, expires }, allowed, waiting);
      } catch {
        return { state: "blocked", reason: "retry" };
      } finally {
        for (const listener of listeners) listener();
      }
    },
    async readGoogle(request: GoogleRequest, signal: AbortSignal): Promise<GoogleResult> {
      try { validateGoogle(request); } catch { return { state: "blocked", reason: "invalid" }; }
      const input = structuredClone(request);
      const expires = Date.now() + input.deadlineMs;
      const waiting = AbortSignal.any([signal, AbortSignal.timeout(input.deadlineMs)]);
      const allowed = () => !waiting.aborted && !stopping && Date.now() < expires;
      try {
        return await enqueue<GoogleResult>({ protocol, action: "google", input, expires }, allowed, waiting);
      } catch { /* The same safe result covers cancellation and worker failure. */ }
      return { state: "blocked", reason: "retry" };
    },
    async changeSource(change: Change, allowed?: () => boolean) {
      const snapshot = structuredClone(change);
      const result = await enqueue<Source | null>({ protocol, action: "change", change: snapshot }, allowed);
      if (result) cancel(result);
      if (result || snapshot.action === "finish") for (const listener of listeners) listener();
      return result;
    },
    async runScoped(lease: Lease, prepare: (signal: AbortSignal) => Promise<Command>): Promise<Result> {
      const id = identity(lease.scope);
      const epoch = lease.epoch;
      const controller = new AbortController();
      operations.set(controller, { id, epoch });
      try {
        const active = (await sources()).some(row => identity(row.scope) === id && row.epoch === epoch && row.state === "active");
        if (!active || stopping || controller.signal.aborted) return { status: "blocked" };
        const command = await prepare(controller.signal);
        if (controller.signal.aborted || identity(command.scope) !== id) return { status: "blocked" };
        return await memory(command, epoch, controller.signal);
      } catch (error) {
        if (controller.signal.aborted) return { status: "blocked" };
        throw error;
      } finally {
        operations.delete(controller);
      }
    },
    health: () => enqueue<WorkerHealth>({ protocol, action: "health" }),
    inbox: (version = protocol) => enqueue<Advice[]>({ protocol: version, action: "inbox" }),
    read: () => enqueue<ViewerSnapshot>({ protocol, action: "read" }),
    subscribe(listener: (event?: "erase" | "memory") => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    async submit(change: SyntheticChange) {
      const snapshot = { ...change };
      validateChange(snapshot);
      const result = await enqueue<WorkerHealth>({ protocol, action: "submit", change: snapshot });
      for (const listener of listeners) listener();
      return result;
    },
    async stop() {
      cancel();
      if (!closed) {
        if (pending) child.kill();
        else await request<null>({ protocol, action: "stop" }).catch(() => child.kill());
      }
      await exited;
    },
  };
}

export { startViewer } from "./loopback.ts";
export { startPrivateViewer } from "./viewer.ts";
export { showViewerCodes } from "./viewer-terminal.ts";
