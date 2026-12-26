import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export function hasGraphics(output: string): boolean {
  const match = /"System Capabilities"\s*=\s*(\d+)/.exec(output);
  // IOPM.h defines kIOPMSystemCapabilityGraphics as bit 1. Dark wakes lack it.
  return Boolean(Number(match?.[1]) & 2);
}

export async function fullWake(): Promise<boolean> {
  if (process.platform !== "darwin") return true;
  const { stdout } = await exec("/usr/sbin/ioreg", ["-r", "-n", "IOPMrootDomain", "-d", "1"], { timeout: 3000 });
  return hasGraphics(stdout);
}

export async function sleepCounter(): Promise<number | undefined> {
  if (process.platform !== "darwin") return;
  try {
    const { stdout } = await exec("/usr/bin/osascript", [
      "-l", "JavaScript", "-e", 'ObjC.import("Foundation"); $.NSProcessInfo.processInfo.systemUptime'
    ], { timeout: 3000 });
    const awake = Number(stdout);
    // Darwin's continuous clock includes sleep. Foundation's systemUptime excludes it.
    if (Number.isFinite(awake) && awake > 0) return Math.round(Number(process.hrtime.bigint() / 1000000n) - awake * 1000);
  } catch {
    // Without a measurement, retain the original wall deadline.
  }
  return;
}
