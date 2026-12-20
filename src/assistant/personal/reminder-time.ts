import { localInstant } from "../../core/time/local-instant.ts";

export function namedZone(zone: unknown): zone is string {
  return typeof zone === "string" && zone.length > 0 && zone.length <= 128 && !/^[+-]/.test(zone);
}

export function quietHours(at: number, zone: string) {
  const time = localInstant(new Date(at).toISOString(), zone).slice(11, 16);
  return time < "08:00" || time >= "22:00";
}
