import { availableParallelism, loadavg } from "node:os";

export function isResourcePressure(load = loadavg()[0] ?? Number.NaN, cores = availableParallelism()): boolean {
  return Number.isFinite(load) && load >= 0 && Number.isFinite(cores) && cores > 0 && load >= cores * 2;
}

export function canRetryPressureCheckpoint(key: string, previous: string[]): boolean {
  return !previous.includes(key);
}
