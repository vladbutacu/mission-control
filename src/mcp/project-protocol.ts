import { createHash } from "node:crypto";
import type { Socket } from "node:net";

export const unavailable = "Project memory unavailable for this run.";

export function projectEndpoint(ticket: string) {
  if (!/^[a-f0-9]{64}$/.test(ticket)) throw Error(unavailable);
  const local = createHash("sha256").update(ticket).digest("hex");
  return "/tmp/mc-notes-" + local + ".sock";
}

export interface ProjectRequest {
  ticket: string;
  root: string;
  runId: string;
  projectId: string;
  name: string;
  args: Record<string, unknown>;
}

export function readMessage(socket: Socket): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let line = "";
    socket.setEncoding("utf8");
    let bytes = 0;
    const deadline = setTimeout(() => socket.destroy(), 15_000);
    socket.once("close", () => clearTimeout(deadline));
    socket.once("error", reject);
    socket.once("close", () => reject(Error(unavailable)));
    socket.on("data", (chunk: string) => {
      bytes += Buffer.byteLength(chunk);
      if (bytes > 8 * 1024 * 1024) {
        socket.destroy();
        return;
      }
      line += chunk;
      if (!chunk.includes("\n")) return;
      clearTimeout(deadline);
      socket.pause();
      try {
        resolve(JSON.parse(line));
      } catch {
        reject(Error(unavailable));
      }
    });
  });
}
