import { execFile } from "node:child_process";
import { promisify } from "node:util";

export type DesktopReminder = (input: { late: boolean; count: number }) => Promise<boolean>;

export function createDesktopReminder(
  platform: NodeJS.Platform,
  run: (file: string, args: string[], options: { timeout: number }) => Promise<unknown>,
): DesktopReminder | undefined {
  if (platform !== "darwin") return undefined;

  return async ({ late, count }) => {
    const message = late
      ? count === 1 ? "Late reminder" : "Late reminders"
      : count === 1 ? "A reminder is due" : "Reminders are due";
    const script = `display notification "${message}. Open Schedule." with title "Mission Control"`;
    try {
      await run("/usr/bin/osascript", ["-e", script], { timeout: 5000 });
      return true;
    } catch (error) {
      if (error instanceof Error && "syscall" in error && error.syscall === "spawn /usr/bin/osascript" &&
          "code" in error && (error.code === "ENOENT" || error.code === "EACCES" || error.code === "EPERM")) {
        return false;
      }
      throw error;
    }
  };
}

export const desktopReminder = createDesktopReminder(process.platform, promisify(execFile));
