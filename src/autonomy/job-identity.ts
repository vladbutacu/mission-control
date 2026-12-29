import { createHash } from "node:crypto";
import type { ClaimKey, Lease } from "../core/storage/claims.ts";

const owner = "maintenance";
const effect = "handler";

export function jobClaimKey(lineage: string, occurrence: string): ClaimKey {
  return { domain: "engineering", owner, lineage, occurrence, effect };
}

export function attemptId(lease: Lease) {
  return JSON.stringify([lease.key.lineage, lease.key.occurrence, lease.generation]);
}

export function attemptLineage(id?: string): string | undefined {
  if (!id) return;
  try {
    const attempt: unknown = JSON.parse(id);
    return Array.isArray(attempt) && typeof attempt[0] === "string" ? attempt[0] : undefined;
  } catch {
    return;
  }
}

export function jobReviewId(attempt: { lineage: string; occurrence: string; generation: number }) {
  return createHash("sha256").update(JSON.stringify(attempt)).digest("hex");
}
