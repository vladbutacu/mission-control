import type { ChildProcess } from "node:child_process";

export function signalProvider(child: ChildProcess, processGroup: boolean, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  if (processGroup) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
    }
  }
  child.kill(signal);
}
