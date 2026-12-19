import { reviewClock } from "./review-clock.ts";
import { identity, receiveKeys } from "./memory/keys.ts";
import type { Enrollment } from "./memory/contract.ts";
import { withTransaction } from "../../core/storage/transactions.ts";
import { incompatible, locked, protocol, type WorkerMessage, type Request } from "./protocol.ts";
import { importEnrollments, openRuntime } from "./runtime.ts";

function send(reply: WorkerMessage) {
  process.send?.(reply);
}

async function supervise(key: Buffer, enrollments: Enrollment[]) {
  const create = process.argv[2] === "create";
  const owner = { path: process.cwd() + "/owner.db", key, create, migrations: [async () => {}] };
  if (enrollments.length) {
    owner.migrations.push(async () => {
      if (!create) await importEnrollments(key, enrollments);
    });
    // Commit the downgrade barrier separately. The lifetime lock rolls back on SIGKILL.
    await withTransaction(owner, async () => {});
    owner.create = false;
  }
  // A separate SQLite write lock lasts for the process lifetime and releases even on SIGKILL.
  await withTransaction(owner, async () => {
    const runtime = await openRuntime(key, create, enrollments, process.argv[3] === "synthetic-google",
      source => send({ loss: source }), reviewClock(process.argv[4], process.argv[5]), scope => send({ erased: scope }));
    for (const entry of enrollments) {
      if (!entry.key.some(Boolean)) send({ erased: entry.scope, purged: true });
    }
    await new Promise<void>((stop, fail) => {
      let busy = false;
      let alarm: ReturnType<typeof setTimeout> | undefined;
      let waking: Promise<void> | undefined;
      function arm() {
        clearTimeout(alarm);
        const delay = runtime.checks.delay();
        if (delay === null) return;
        alarm = setTimeout(() => {
          waking = runtime.checks.wake().then(() => {
            send({ woke: true });
            if (!busy) arm();
          }).catch(fail);
        }, Math.min(delay, 2147483647));
      }
      let accept: ((allowed: boolean) => void) | undefined;
      function confirm() {
        return new Promise<boolean>(resolve => {
          accept = resolve;
          send({ prepared: true });
        });
      }
      async function receive(request: Request) {
        if (request.action === "acceptGoogle" && request.protocol === protocol && accept) {
          accept(request.accepted === true);
          accept = undefined;
          return;
        }
        if (busy) throw Error(locked);
        if (request.protocol !== protocol) {
          send({ error: incompatible });
          return;
        }
        busy = true;
        clearTimeout(alarm);
        await waking;
        if (request.action !== "stop" && runtime.checks.delay() === 0) {
          await runtime.checks.wake();
          send({ woke: true });
        }
        switch (request.action) {
          case "syncGoogle": {
            const remaining = request.expires - Date.now();
            const value = remaining > 0 ? await runtime.syncGoogle(request.input, AbortSignal.timeout(remaining), confirm)
              : { state: "blocked", reason: "retry" } as const;
            await runtime.checks.changed();
            send({ value });
            break;
          }
          case "google": {
            const remaining = request.expires - Date.now();
            send({ value: remaining > 0 ? await runtime.readGoogle(request.input, AbortSignal.timeout(remaining), confirm)
              : { state: "blocked", reason: "retry" } });
            break;
          }
          case "suggest": send({ value: await runtime.suggest(request.input) }); break;
          case "discuss": send({ value: await runtime.discuss(request.input, request.topic, confirm) }); break;
          case "clarify": send({ value: await runtime.clarify(request.id, request.lease, confirm) }); break;
          case "review": {
            const value = await runtime.review(request.ref, confirm);
            if (value.status === "saved" || value.status === "forgotten") await runtime.checks.changed();
            send({ value });
            break;
          }
          case "previewReview": send({ value: await runtime.checks.preview(request.ref, request.edit) }); break;
          case "adjustReview": send({ value: await runtime.adjustReview(request.change, confirm) }); break;
          case "deliver": send({ value: await runtime.checks.deliver(request.input, confirm) }); break;
          case "correlate":
          case "chooseDecision": send({ value: await runtime.checks.decide(request.input, confirm).catch(() => false) }); break;
          case "advanceClock": send({ value: await runtime.checks.advance(request.at) }); break;
          case "sources": send({ value: await runtime.sources() }); break;
          case "records": {
            const value = await runtime.manage(request.lease, request.input, confirm);
            if (value.kind === "receipt") await runtime.checks.changed();
            send({ value });
            break;
          }
          case "change": {
            const value = await runtime.change(request.change);
            if (value?.state === "deleting") {
              const entry = enrollments.find(row => identity(row.scope) === identity(value.scope));
              if (!entry) throw Error(locked);
              entry.key.fill(0);
              send({ erased: value.scope, purged: true });
            }
            if (value) await runtime.checks.changed();
            send({ value });
            break;
          }
          case "memory": {
            const value = await runtime.memory(request.command, request.epoch);
            if (value.status === "ok" && value.op === "write") await runtime.checks.changed();
            send({ value });
            break;
          }
          case "health": send({ value: (await runtime.read()).health }); break;
          case "read": send({ value: await runtime.read() }); break;
          case "inbox": send({ value: await runtime.inbox() }); break;
          case "submit": {
            const value = await runtime.tick(request.change);
            send(value ? { value: (await runtime.read()).health } : { error: "Stale or conflicting revision" });
            break;
          }
          case "stop": stop(); return;
          default: throw Error(locked);
        }
        busy = false;
        arm();
      }
      process.on("message", (request: Request) => { void receive(request).catch(fail); });
      arm();
      send({ value: runtime.health });
    });
  });
  send({ value: null });
}

async function main() {
  if (!process.send || !["create", "resume"].includes(process.argv[2] ?? "")) throw Error(locked);
  process.umask(0o077);
  process.once("disconnect", () => process.exit(1));
  await receiveKeys(supervise);
}

void main().catch(() => { process.exitCode = 1; }).finally(() => {
  process.removeAllListeners("disconnect");
  if (process.connected) process.disconnect?.();
});
