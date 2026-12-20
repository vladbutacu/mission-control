import { randomBytes } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { isDeepStrictEqual } from "node:util";
import { integer, label, requireValid } from "../memory/engine.ts";
import { executeProjectOperation } from "../memory/project-operations.ts";
import { withProjectNotes, type ProjectNotes, type ProjectStore } from "../memory/project-store.ts";
import { projectEndpoint, readMessage, type ProjectRequest } from "./project-protocol.ts";

interface RunSession {
  root: string;
  runId: string;
  store: ProjectStore;
  current(): Promise<ProjectStore | undefined>;
  withNotes?<T>(operation: string, work: (notes: ProjectNotes) => Promise<T>): Promise<T>;
  clock?: () => number;
  expiresAt?: number;
  readonly?: boolean;
}

const lifetime = 15 * 60 * 1000;

// The calling host retains the store. A client gets only the lease for this turn.
export async function openProjectSession(options: RunSession) {
  const { root, runId, current, clock = Date.now } = options;
  const store = { ...options.store, key: Buffer.from(options.store.key), scope: { ...options.store.scope }, create: false };
  const readonly = options.readonly === true;
  const started = clock();
  const expiresAt = Math.min(started + lifetime, options.expiresAt ?? Infinity);
  requireValid(label(runId) && integer(started) && integer(expiresAt) && expiresAt > started);
  const ticket = randomBytes(32).toString("hex");
  let closed = false;

  async function check() {
    const active = await current();
    const now = clock();
    requireValid(!closed && integer(now) && now >= started && now < expiresAt && !!active &&
      active.path === store.path && active.deletionGeneration === store.deletionGeneration &&
      isDeepStrictEqual(active.scope, store.scope) && store.key.equals(active.key));
    return now;
  }

  async function answer(request: ProjectRequest) {
    requireValid(request.ticket === ticket && request.root === root &&
      request.runId === runId && request.projectId === store.scope.project);
    requireValid(!readonly || request.name !== "project_memory_capture");
    await check();
    const execute = async (notes: ProjectNotes) => {
      const now = await check();
      const value = executeProjectOperation(notes, store.scope, runId, request.name, request.args, now);
      await check();
      return value;
    };
    const result = options.withNotes ? await options.withNotes(request.name, execute) : await withProjectNotes(store, execute);
    // After commit a capture must return its receipt. A failed reply would invite a duplicate.
    if (request.name !== "project_memory_capture") await check();
    return { value: result };
  }

  await check();
  const sockets = new Set<Socket>();
  const host = createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    void readMessage(socket)
      .then(input => answer(input as ProjectRequest))
      .catch(() => ({}))
      .then(reply => {
        if (!socket.destroyed) socket.end(JSON.stringify(reply) + "\n", () => socket.destroy());
      });
  });
  await new Promise<void>((resolve, reject) => {
    host.once("error", reject);
    host.listen(projectEndpoint(ticket), () => {
      host.off("error", reject);
      resolve();
    });
  });
  host.unref();
  return {
    env: { HARNESS_ROOT: root, HARNESS_RUN_ID: runId, HARNESS_PROJECT_ID: store.scope.project, HARNESS_PROJECT_SESSION: ticket },
    async close() {
      if (closed) return;
      closed = true;
      for (const socket of sockets) socket.destroy();
      await new Promise<void>(resolve => host.close(() => resolve()));
      store.key.fill(0);
    }
  };
}
