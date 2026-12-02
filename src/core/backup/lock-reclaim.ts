import { createHash } from "node:crypto";
import { createServer, type Server } from "node:net";

const RETRY_MS = 20;
const MAX_WAIT_MS = 2_000;
const PORT_START = 40_000;
const PORT_COUNT = 20_000;

function portFor(identity: string): number {
  const hash = createHash("sha256").update(identity).digest();
  return PORT_START + hash.readUInt32BE(0) % PORT_COUNT;
}

function tryListen(port: number): Promise<Server | null> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    const onError = (error: NodeJS.ErrnoException): void => {
      server.removeAllListeners("error");
      if (error.code === "EADDRINUSE") {
        server.close();
        resolve(null);
      } else {
        reject(error);
      }
    };
    server.once("error", onError);
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => {
      server.removeListener("error", onError);
      resolve(server);
    });
  });
}

async function acquireReclaimGate(identity: string): Promise<Server> {
  const port = portFor(identity);
  const deadline = Date.now() + MAX_WAIT_MS;
  for (;;) {
    const server = await tryListen(port);
    if (server) return server;
    if (Date.now() >= deadline) {
      throw new Error("Could not acquire the shared backup lock recovery guard.");
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_MS));
  }
}

/** Serialize stale archive-lock reclamation with a kernel-released loopback lease. */
export async function withBackupLockReclaim<T>(identity: string, work: () => Promise<T>): Promise<T> {
  const server = await acquireReclaimGate(identity);
  try {
    return await work();
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
    });
  }
}
