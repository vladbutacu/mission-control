import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";
import type { startPrivateViewer } from "./viewer.ts";

type Issuer = Pick<Awaited<ReturnType<typeof startPrivateViewer>>, "issueGrant">;

export function showViewerCodes(
  viewer: Issuer,
  input: Readable & { isTTY?: boolean } = process.stdin,
  output: Writable & { isTTY?: boolean } = process.stdout,
  { signal, dashboardPort }: { signal?: AbortSignal; dashboardPort?: number } = {},
) {
  if (!input.isTTY || !output.isTTY) throw Error("Open Sam in an interactive terminal.");
  if (dashboardPort !== undefined &&
      (!Number.isInteger(dashboardPort) || dashboardPort < 1 || dashboardPort > 65535)) throw Error("Invalid dashboard port");
  signal?.throwIfAborted();
  const lines = createInterface({ input, terminal: false, signal });
  const address = dashboardPort ? "Open http://127.0.0.1:" + dashboardPort + "/#/assistant\n\n" : "";
  let clear: ReturnType<typeof setTimeout>;
  function draw(code?: string) {
    output.write("\x1b[2J\x1b[HSam\n\n" + address + (code ? "Code  " + code + "\n\n" : "") +
      "Press Return for a new code. Type q and press Return to close.\n");
  }
  // Use the alternate screen so the code stays out of normal terminal scrollback.
  output.write("\x1b[?1049h");
  draw();
  return new Promise<void>((resolve, reject) => {
    function failed() {
      reject(Error("Sam’s terminal is unavailable."));
      lines.close();
    }
    function handleLine(line: string) {
      if (line.trim() === "q") return lines.close();
      if (line.trim()) return;
      try {
        const { code, expiresAt } = viewer.issueGrant();
        clearTimeout(clear);
        draw(code);
        clear = setTimeout(draw, Math.max(0, expiresAt - Date.now()));
      } catch {
        failed();
      }
    }
    lines.on("line", handleLine);
    output.once("error", failed);
    lines.once("error", failed);
    lines.once("close", () => {
      lines.off("line", handleLine);
      clearTimeout(clear);
      output.off("error", failed);
      if (!output.destroyed) output.write("\x1b[2J\x1b[?1049l");
      resolve();
    });
  });
}
