import { classes, intelligenceOf } from "../assessment.ts";
import type { RouteRequest } from "./optimizer.ts";
import type { ModelPoolConfig } from "./types.ts";
import { capacityStatus, type UsageSnapshot } from "./usage.ts";
import type { AgentConfigBundle } from "./types.ts";

type Entry = { pool: ModelPoolConfig; cost: NonNullable<ModelPoolConfig["cost"]>; headroom: number };

export function sharedHeadroom(bundle: AgentConfigBundle, pool: ModelPoolConfig, index: Map<string, UsageSnapshot>) {
  if (!pool.quotaGroup) return 1;
  let remaining = 1;
  for (const other of bundle.pools) {
    if (other.quotaGroup !== pool.quotaGroup) continue;
    const tool = bundle.tools.find(t => t.id === other.toolId);
    if (!tool) continue;
    remaining = Math.min(remaining, capacityStatus(tool.usage, index.get(tool.id)).remainingFraction,
      capacityStatus(other.usage, index.get(other.toolId + "::" + other.id)).remainingFraction);
  }
  return remaining;
}

function price(entry: Entry, request: RouteRequest) {
  if (entry.cost === "included" || entry.cost === "free") return 0;
  const rates = entry.pool.rates;
  const v = request.volume;
  const date = entry.pool.profile?.effectiveDate;
  if (entry.cost !== "metered" || !rates || !v || (date && Date.parse(date) > Date.now())) return;
  return (rates.input * v.input + rates.output * v.output + (rates.cached ?? rates.input) * v.cached +
    (rates.write ?? rates.input) * v.write) / 1e6;
}

function fit(pool: ModelPoolConfig, request: RouteRequest) {
  const tags = pool.profile?.strengths ?? pool.profile?.detected?.strengths ?? [];
  return request.strengths?.filter(tag => tags.includes(tag)).length ?? 0;
}

export function rankRoutes(a: Entry, b: Entry, request: RouteRequest) {
  const rank = (entry: Entry) => {
    const tier = intelligenceOf(entry.pool);
    return tier ? classes.indexOf(tier) : 4;
  };
  const cost = { free: 0, included: 0, metered: 1, unknown: 2 };
  const observedA = request.stats?.get(a.pool.profile?.identity ?? "");
  const observedB = request.stats?.get(b.pool.profile?.identity ?? "");
  const quality = observedA?.quality !== undefined && observedB?.quality !== undefined
    ? observedB.quality - observedA.quality : 0;
  const latency = observedA && observedB ? observedA.latency - observedB.latency : 0;
  return rank(a) - rank(b) || cost[a.cost] - cost[b.cost] ||
    (price(a, request) ?? Infinity) - (price(b, request) ?? Infinity) ||
    b.headroom - a.headroom || fit(b.pool, request) - fit(a.pool, request) || quality || latency ||
    Number(b.pool.id === request.preferredPoolId) - Number(a.pool.id === request.preferredPoolId);
}

export function routeSummary(chosen: Entry, request: RouteRequest) {
  if (!request.target) return "";
  const tier = intelligenceOf(chosen.pool);
  const estimate = price(chosen, request);
  const selection = !tier ? "unclassified fallback" : tier === request.target ? tier : "promoted to " + tier;
  return " · " + [request.rationale, request.target + " requested", selection,
    estimate === undefined ? "estimate unavailable" : estimate === 0 ? "no incremental cost" :
      "estimated $" + estimate.toPrecision(3), request.preferredPoolId === chosen.pool.id ? "app default" : ""]
    .filter(Boolean).join(" · ");
}
