import { createHash } from "node:crypto";
import { extractConfiguredModel } from "./model-identity.ts";
import type { ModelPoolConfig } from "./types.ts";

export type Intelligence = NonNullable<ModelPoolConfig["intelligence"]>;
export interface ModelProfile {
  version: 1;
  identity?: string | undefined;
  description?: string | undefined;
  strengths?: string[] | undefined;
  rateSource?: string | undefined;
  effectiveDate?: string | undefined;
  detected?: {
    description?: string | undefined;
    intelligence?: Intelligence | undefined;
    strengths?: string[] | undefined;
    evidence?: string | undefined;
    confidence?: "high" | "medium" | undefined;
  };
}

// Exact catalog records are calibration data. Unknown variants need their own evidence.
const calibration = new Map<string, Intelligence>([
  ["gpt-6.2-astra", "frontier"], ["gpt-6.2-sol", "advanced"], ["gpt-6.1-terra", "standard"],
  ["gpt-6-astra", "frontier"], ["gpt-6-sol", "advanced"], ["gpt-6.1-sol", "advanced"], ["gpt-5.6-luna", "light"],
  ["gpt-6-luna", "light"], ["claude-fable-5", "frontier"], ["claude-opus-4-8", "advanced"],
  ["claude-sonnet-5", "standard"], ["claude-sonnet-4-5", "standard"], ["claude-haiku-4-5-20251001", "light"]
]);

function clean(value: unknown) {
  return typeof value === "string" ? value.trim().slice(0, 400) || undefined : undefined;
}

function strengths(value: unknown) {
  return Array.isArray(value) ? [...new Set(value.filter((v): v is string =>
    typeof v === "string" && /^[a-z0-9-]{1,40}$/.test(v)))].slice(0, 12) : undefined;
}

export function routeIdentity(pool: ModelPoolConfig) {
  return createHash("sha256").update(JSON.stringify([pool.toolId, pool.id, pool.modelArgs,
    Object.entries(pool.modelEnv).sort()])).digest("hex");
}

export function withProfile(pool: ModelPoolConfig, raw: unknown): ModelPoolConfig {
  const model = extractConfiguredModel(pool.modelArgs);
  const identity = routeIdentity(pool);
  let source = (raw as ModelProfile | undefined)?.version === 1 ? raw as ModelProfile : undefined;
  if (source?.identity && source.identity !== identity) {
    source = undefined;
    delete pool.intelligence;
    delete pool.rates;
    delete pool.cost;
    delete pool.quotaGroup;
    delete pool.identity;
    delete pool.reasoningClass;
    delete pool.features;
    delete pool.effortSettings;
  }
  const auto = source?.detected;
  const known = calibration.get(model);
  const detectedClass = known ?? (auto?.confidence === "high" && clean(auto.evidence) &&
    ["light", "standard", "advanced", "frontier"].includes(auto.intelligence ?? "") ? auto.intelligence : undefined);
  if (!source && !known && !pool.intelligence && !pool.rates && !pool.quotaGroup) return pool;
  const date = clean(source?.effectiveDate);
  if (date && (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date)) ||
    new Date(date).toISOString().slice(0, 10) !== date)) throw new Error("Invalid rate date.");
  pool.profile = {
    version: 1, identity, description: clean(source?.description), strengths: strengths(source?.strengths),
    rateSource: clean(source?.rateSource), effectiveDate: date,
    detected: {
      description: clean(auto?.description), intelligence: detectedClass, strengths: strengths(auto?.strengths),
      evidence: known ? "Catalog calibration" : clean(auto?.evidence),
      confidence: known ? "high" : auto?.confidence === "high" || auto?.confidence === "medium" ? auto.confidence : undefined
    }
  };
  return pool;
}
