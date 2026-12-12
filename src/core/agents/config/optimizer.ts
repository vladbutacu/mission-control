import { rankRoutes, routeSummary, sharedHeadroom } from "./ranking.ts";
import { classes, intelligenceOf, reasoningClassOf } from "../assessment.ts";
import type { Intelligence } from "./profile.ts";
import type { Volume } from "../routing-history.ts";
import type { ModelPoolId, ToolId } from "../../types.ts";
import { poolSupportsRequiredFeatures } from "./pool-features.ts";
import { equivalentPoolForTool, modelNameOf } from "./pool-equivalence.ts";
import type { CapabilityFeature } from "../capability-profiles/types.ts";
import { launchModeFailure } from "../../../runners/adapter.ts";
import { capacityStatus, indexUsage, type CapacityStatus, type UsageSnapshots } from "./usage.ts";
import type {
  AgentConfigBundle,
  AgentToolConfig,
  ModelPoolConfig,
  RoutingProfileConfig
} from "./types.ts";

/** Usage snapshots older than this are not trusted for exhaustion gating. */
const STALE_USAGE_MS = 30 * 60 * 1000;

export type RejectReason =
  | "disabled"
  | "missing-capability"
  | "missing-feature"
  | "tool-disabled"
  | "not-installed"
  | "authentication-failed"
  | "quota-exhausted"
  | "incompatible-identity"
  | "unsupported-mode"
  | "missing-reasoning-class"
  | "intelligence-class"
  | "effort-mismatch"
  | "metered-not-allowed"
  | "unknown-cost"
  | "superseded-by-override";

export interface RejectedCandidate {
  toolId: ToolId;
  modelPoolId: ModelPoolId;
  reason: RejectReason;
  detail?: string;
}

export interface RoutingExplanation {
  policy?: { version: 1; requested: Intelligence; maximum: Intelligence; selected: Intelligence | "unknown" };
  capability: string;
  candidateCount: number;
  rejected: RejectedCandidate[];
  rankingBasis: string;
}

export interface RouteRequest {
  selectedIdentity?: string;
  review?: boolean;
  target?: Intelligence;
  maximum?: Intelligence;
  strengths?: string[];
  rationale?: string;
  volume?: Volume;
  stats?: Map<string, { quality?: number; latency: number }>;
  strictEffort?: boolean;
  preferredPoolId?: string;
  /** Workflow role (author/reviewer/...) or capability to route. */
  role: string;
  /** Capability the model pool must advertise. Falls back to the profile or the role. */
  capability?: string;
  /** Features a pool must support (vision, tool-use, ...). */
  requiredFeatures?: CapabilityFeature[];
  /** When provided, only tools whose command is installed are eligible. */
  installedToolIds?: Set<ToolId>;
  /** Tools with a current, tool-scoped authentication failure. */
  unavailableToolIds?: Set<ToolId>;
  /** Pools whose provider does not fit the tool's detected override (never routed). */
  supersededPoolIds?: Set<ModelPoolId>;
  /** Workflow tool preference; ranked first but may fall back when ineligible. */
  preferredToolId?: ToolId;
  /** Actual runner mode, so adapter guarantees are filtered before ranking. */
  executionMode?: "execute" | "plan" | "classify";
  minimumReasoningClass?: "standard" | "advanced";
  desiredEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  /** One-stage override to permit a lower known class after explicit operator approval. */
  allowLowerReasoningClass?: boolean;
}

export interface RouteResult {
  toolId: ToolId;
  modelPoolId: ModelPoolId;
  tier: ModelPoolConfig["tier"];
  effectiveEffort?: "low" | "medium" | "high" | "xhigh" | "max";
  qualityException?: boolean;
  reason: string;
  explanation: RoutingExplanation;
}

export type RouteDecision =
  | { status: "selected"; route: RouteResult }
  | {
      status: "blocked";
      reason: "reasoning-class" | "no-eligible-route";
      requiredReasoningClass?: "standard" | "advanced";
      alternatives: RouteResult[];
    };

interface Candidate {
  tool: AgentToolConfig;
  pool: ModelPoolConfig;
  /** Lower of the tool/pool remaining fractions; drives quota tie-breaking. */
  headroom: number;
  effectiveEffort?: RouteResult["effectiveEffort"];
  cost: NonNullable<ModelPoolConfig["cost"]>;
}

const EFFORT_RANK = { low: 0, medium: 1, high: 2, xhigh: 3, max: 4 } as const;

export function resolvePoolEffort(
  tool: AgentToolConfig,
  pool: ModelPoolConfig,
  request: RouteRequest
): RouteResult["effectiveEffort"] {
  if (pool.effortSettings?.kind === "fixed") return pool.effortSettings.value;
  if (pool.effortSettings?.kind === "unknown") return undefined;
  if (!tool.supportsEffort || !request.desiredEffort) return undefined;
  const supported = pool.effortSettings?.kind === "configurable"
    ? pool.effortSettings.levels ?? Object.keys(EFFORT_RANK) as Array<keyof typeof EFFORT_RANK>
    : Object.keys(EFFORT_RANK) as Array<keyof typeof EFFORT_RANK>;
  return supported.reduce<(keyof typeof EFFORT_RANK) | undefined>((best, level) => {
    if (!best) return level;
    const distance = Math.abs(EFFORT_RANK[level] - EFFORT_RANK[request.desiredEffort!]);
    const bestDistance = Math.abs(EFFORT_RANK[best] - EFFORT_RANK[request.desiredEffort!]);
    return distance < bestDistance || (distance === bestDistance && EFFORT_RANK[level] < EFFORT_RANK[best]) ? level : best;
  }, undefined);
}

export function poolSupportsEffort(tool: AgentToolConfig, pool: ModelPoolConfig): boolean {
  if (pool.effortSettings?.kind === "fixed" || pool.effortSettings?.kind === "unknown") return false;
  return tool.supportsEffort;
}

function costFor(pool: ModelPoolConfig): Candidate["cost"] {
  return pool.cost ?? (pool.tier === "free" ? "free" : "unknown");
}

function profileFor(bundle: AgentConfigBundle, role: string): RoutingProfileConfig | undefined {
  return bundle.profiles.find((profile) => profile.role === role);
}

function isExhausted(status: CapacityStatus): boolean {
  return status.state === "exhausted";
}

function usageIsStale(usage: UsageSnapshots): boolean {
  const refreshed = Date.parse(usage.refreshedAt);
  return !Number.isFinite(refreshed) || Date.now() - refreshed > STALE_USAGE_MS;
}

function reject(
  toolId: ToolId,
  modelPoolId: ModelPoolId,
  reason: RejectReason,
  detail?: string
): RejectedCandidate {
  return { toolId, modelPoolId, reason, ...(detail ? { detail } : {}) };
}

function evaluatePool(
  bundle: AgentConfigBundle,
  usage: UsageSnapshots,
  request: RouteRequest,
  capability: string,
  pool: ModelPoolConfig,
  rejected: RejectedCandidate[]
): Candidate | null {
  if (!pool.enabled) {
    rejected.push(reject(pool.toolId, pool.id, "disabled"));
    return null;
  }
  if (request.supersededPoolIds?.has(pool.id)) {
    rejected.push(reject(pool.toolId, pool.id, "superseded-by-override"));
    return null;
  }
  if (capability && !pool.capabilities.includes(capability)) {
    rejected.push(reject(pool.toolId, pool.id, "missing-capability", capability));
    return null;
  }

  const toolsById = new Map(bundle.tools.map((tool) => [tool.id, tool]));
  const tool = toolsById.get(pool.toolId);
  if (!tool || !tool.enabled) {
    rejected.push(reject(pool.toolId, pool.id, "tool-disabled"));
    return null;
  }
  if (request.unavailableToolIds?.has(tool.id)) {
    rejected.push(reject(pool.toolId, pool.id, "authentication-failed"));
    return null;
  }
  if (request.executionMode) {
    const failure = launchModeFailure(tool, request.executionMode);
    if (failure) {
      rejected.push(reject(pool.toolId, pool.id, "unsupported-mode", failure));
      return null;
    }
  }
  const poolClass = reasoningClassOf(pool);
  const lowerClassAccepted = request.minimumReasoningClass === "advanced" &&
    request.allowLowerReasoningClass === true && poolClass === "standard";
  if (
    request.minimumReasoningClass &&
    (poolClass === undefined ||
      (request.minimumReasoningClass === "advanced" && poolClass !== "advanced" && !lowerClassAccepted) ||
      (request.minimumReasoningClass === "standard" && poolClass !== "standard" && poolClass !== "advanced"))
  ) {
    rejected.push(reject(pool.toolId, pool.id, "missing-reasoning-class", poolClass ?? "unknown"));
    return null;
  }
  const cost = costFor(pool);
  const policy = bundle.routingPolicy;
  if (
    cost === "metered" &&
    (policy?.allowMetered !== true || policy.costPreference === "no-extra-spend")
  ) {
    rejected.push(reject(pool.toolId, pool.id, "metered-not-allowed"));
    return null;
  }
  if (policy?.costPreference === "no-extra-spend" && cost === "unknown") {
    rejected.push(reject(pool.toolId, pool.id, "unknown-cost"));
    return null;
  }
  if (request.installedToolIds && !request.installedToolIds.has(tool.id)) {
    rejected.push(reject(pool.toolId, pool.id, "not-installed"));
    return null;
  }
  if (!poolSupportsRequiredFeatures(tool, pool, request.requiredFeatures)) {
    const missing = request.requiredFeatures?.find(
      (feature) => !poolSupportsRequiredFeatures(tool, pool, [feature])
    );
    rejected.push(reject(pool.toolId, pool.id, "missing-feature", missing));
    return null;
  }

  const tier = intelligenceOf(pool);
  if (request.target && !tier && bundle.pools.some(other => other.enabled && other.toolId === pool.toolId &&
      other.capabilities.includes(capability) && !request.supersededPoolIds?.has(other.id) && intelligenceOf(other))) {
    rejected.push(reject(pool.toolId, pool.id, "intelligence-class", "unclassified, set a tier or pin explicitly"));
    return null;
  }
  if (request.target && tier && ((classes.indexOf(tier) < classes.indexOf(request.target) && !lowerClassAccepted) ||
      classes.indexOf(tier) > classes.indexOf(request.maximum ?? "advanced"))) {
    rejected.push(reject(pool.toolId, pool.id, "intelligence-class", tier + " outside " + request.target + " to " + (request.maximum ?? "advanced")));
    return null;
  }
  const effectiveEffort = resolvePoolEffort(tool, pool, request);
  if (request.strictEffort && request.desiredEffort && effectiveEffort !== request.desiredEffort) {
    rejected.push(reject(pool.toolId, pool.id, "effort-mismatch", request.desiredEffort));
    return null;
  }
  const staleUsage = usageIsStale(usage);
  const usageIndex = indexUsage(usage);
  const toolSnap = usageIndex.get(tool.id);
  const poolSnap = usageIndex.get(`${tool.id}::${pool.id}`) ?? toolSnap;
  const toolStatus = capacityStatus(tool.usage, toolSnap);
  const poolStatus = capacityStatus(pool.usage, poolSnap);
  const shared = staleUsage ? 1 : sharedHeadroom(bundle, pool, usageIndex);
  if (!staleUsage && (shared === 0 || isExhausted(toolStatus) || isExhausted(poolStatus))) {
    rejected.push(reject(pool.toolId, pool.id, "quota-exhausted"));
    return null;
  }

  return {
    tool,
    pool,
    headroom: staleUsage ? 1 : Math.min(shared, toolStatus.remainingFraction, poolStatus.remainingFraction),
    effectiveEffort,
    cost
  };
}

function gatherCandidates(
  bundle: AgentConfigBundle,
  usage: UsageSnapshots,
  request: RouteRequest,
  capability: string,
  rejected: RejectedCandidate[]
): Candidate[] {
  const candidates: Candidate[] = [];
  for (const pool of bundle.pools) {
    if (pool.toolId === "freehand" && request.preferredToolId !== pool.toolId) continue;
    const candidate = evaluatePool(bundle, usage, request, capability, pool, rejected);
    if (candidate) candidates.push(candidate);
  }
  return candidates;
}

function preferToolIds(request: RouteRequest, profile: RoutingProfileConfig | undefined): ToolId[] {
  const ids = [...(profile?.preferToolIds ?? [])];
  if (request.preferredToolId && !ids.includes(request.preferredToolId)) {
    ids.unshift(request.preferredToolId);
  }
  return ids;
}

function effortDistance(candidate: Candidate, desiredEffort?: RouteRequest["desiredEffort"]): number {
  if (!desiredEffort) return 0;
  if (!candidate.effectiveEffort) return Number.POSITIVE_INFINITY;
  return Math.abs(EFFORT_RANK[candidate.effectiveEffort] - EFFORT_RANK[desiredEffort]);
}

function compareCandidates(
  a: Candidate,
  b: Candidate,
  preferToolIds: ToolId[],
  request: RouteRequest,
  costPreference?: string
): number {
  if (request.target) {
    if ((request.role === "reviewer" || request.review) && request.desiredEffort) {
      const adequate = (c: Candidate) => c.effectiveEffort && EFFORT_RANK[c.effectiveEffort] >= EFFORT_RANK[request.desiredEffort!] ? 1 : 0;
      const difference = adequate(b) - adequate(a);
      if (difference) return difference;
    }
    const order = rankRoutes(a, b, request);
    if (order) return order;
  } else if (costPreference === "included-first") {
    const costRank = { free: 0, included: 1, metered: 2, unknown: 3 };
    if (costRank[a.cost] !== costRank[b.cost]) return costRank[a.cost] - costRank[b.cost];
  }
  const aPref = preferToolIds.indexOf(a.tool.id);
  const bPref = preferToolIds.indexOf(b.tool.id);
  if (aPref !== bPref) {
    const an = aPref === -1 ? Number.POSITIVE_INFINITY : aPref;
    const bn = bPref === -1 ? Number.POSITIVE_INFINITY : bPref;
    return an - bn;
  }
  const aEffortDistance = effortDistance(a, request.desiredEffort);
  const bEffortDistance = effortDistance(b, request.desiredEffort);
  if (aEffortDistance !== bEffortDistance) return aEffortDistance - bEffortDistance;
  if (a.pool.tier !== b.pool.tier) return a.pool.tier === "free" ? -1 : 1;
  if (a.headroom !== b.headroom) return b.headroom - a.headroom;
  return a.pool.id.localeCompare(b.pool.id);
}

function describe(candidate: Candidate, role: string): string {
  const tierLabel = candidate.pool.tier === "free" ? "free" : "paid";
  return `routed ${role} → ${candidate.tool.id}/${candidate.pool.id} (${tierLabel})`;
}

export function routeAgent(
  bundle: AgentConfigBundle,
  usage: UsageSnapshots,
  request: RouteRequest
): RouteResult | null {
  const profile = profileFor(bundle, request.role);
  const capability = request.capability ?? profile?.requiredCapability ?? request.role;
  const toolPrefs = preferToolIds(request, profile);
  const rejected: RejectedCandidate[] = [];

  const candidates = gatherCandidates(bundle, usage, request, capability, rejected);
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => compareCandidates(a, b, toolPrefs, request, bundle.routingPolicy?.costPreference));
  const chosen = candidates[0]!;
  const staleUsage = usageIsStale(usage);
  return {
    toolId: chosen.tool.id,
    modelPoolId: chosen.pool.id,
    tier: chosen.pool.tier,
    ...(chosen.effectiveEffort ? { effectiveEffort: chosen.effectiveEffort } : {}),
    ...(request.minimumReasoningClass === "advanced" && reasoningClassOf(chosen.pool) === "standard"
      ? { qualityException: true }
      : {}),
    reason: describe(chosen, request.role) + routeSummary(chosen, request),
    explanation: {
      capability,
      candidateCount: candidates.length,
      ...(request.target ? { policy: { version: 1, requested: request.target,
        maximum: request.maximum ?? "advanced", selected: intelligenceOf(chosen.pool) ?? "unknown" } } : {}),
      rejected,
      rankingBasis: request.target ? "class, estimated cost, quota, strengths, quality, latency, preferences, effort, pool" : [
        ...(bundle.routingPolicy?.costPreference === "included-first" ? ["cost"] : []),
        "preferred-tool", "effort fit", "tier", "headroom", "pool-id"
      ].join(", ") + (staleUsage ? " (stale usage: quota not trusted)" : "")
    }
  };
}

/** Return a selected route or a typed blocked result with eligible lower-class alternatives. */
export function evaluateRoute(
  bundle: AgentConfigBundle,
  usage: UsageSnapshots,
  request: RouteRequest
): RouteDecision {
  const route = routeAgent(bundle, usage, request);
  if (route) return { status: "selected", route };
  if (request.minimumReasoningClass === "advanced") {
    const lower = routeAgent(bundle, usage, { ...request, allowLowerReasoningClass: true });
    if (lower?.qualityException) {
      return {
        status: "blocked",
        reason: "reasoning-class",
        requiredReasoningClass: "advanced",
        alternatives: [lower]
      };
    }
  }
  return { status: "blocked", reason: "no-eligible-route", alternatives: [] };
}

export type PinValidationResult =
  | { ok: true; pool: ModelPoolConfig; reason: string; effectiveEffort?: RouteResult["effectiveEffort"] }
  | { ok: false; reason: RejectReason; detail: string };

export function validatePinnedPool(
  bundle: AgentConfigBundle,
  usage: UsageSnapshots,
  request: RouteRequest,
  toolId: ToolId,
  modelPoolId: ModelPoolId
): PinValidationResult {
  const registered = bundle.pools.find((entry) => entry.id === modelPoolId);
  if (!registered) {
    return { ok: false, reason: "incompatible-identity", detail: `Model pool "${modelPoolId}" is not registered.` };
  }
  // One model can be offered by several tools. A pin follows the model to the selected tool.
  const pool = equivalentPoolForTool(bundle, registered, toolId);
  if (!pool) {
    return {
      ok: false,
      reason: "incompatible-identity",
      detail: `Tool "${toolId}" has no enabled copy of model "${modelNameOf(registered)}" (pinned through "${registered.toolId}"). ` +
        `Add that model to "${toolId}" or choose another one.`
    };
  }
  const profile = profileFor(bundle, request.role);
  const capability = request.capability ?? profile?.requiredCapability ?? request.role;
  const rejected: RejectedCandidate[] = [];
  const { target: _target, ...pinned } = request;
  const candidate = evaluatePool(bundle, usage, pinned, capability, pool, rejected);
  if (!candidate) {
    const first = rejected[0]!;
    return {
      ok: false,
      reason: first.reason,
      detail: describeRejection(first)
    };
  }
  return {
    ok: true,
    pool,
    ...(candidate.effectiveEffort ? { effectiveEffort: candidate.effectiveEffort } : {}),
    reason: `pinned ${request.role} → ${toolId}/${modelPoolId}`
  };
}

export function formatPinRouteFailure(
  toolId: ToolId,
  modelPoolId: ModelPoolId,
  validation: Extract<PinValidationResult, { ok: false }>
): string {
  return (
    `Pinned model pool "${modelPoolId}" for tool "${toolId}" cannot run: ${validation.detail} ` +
    `Clear the pin or choose an eligible pool in Settings → Agents.`
  );
}

function describeRejection(rejection: RejectedCandidate): string {
  const reason = rejection.reason.replaceAll("-", " ");
  return rejection.detail ? `${reason} (${rejection.detail})` : reason;
}

export function formatNoRouteMessage(
  bundle: AgentConfigBundle, role: string, usage?: UsageSnapshots, request?: RouteRequest
): string {
  const capability = request?.capability ?? profileFor(bundle, role)?.requiredCapability ?? role;
  const rejected: RejectedCandidate[] = [];
  if (usage && request) gatherCandidates(bundle, usage, request, capability, rejected);
  const enabled = rejected.filter(row => row.reason !== "disabled" && row.reason !== "tool-disabled");
  const reasons = [...new Set((enabled.length ? enabled : rejected)
    .map(row => `${row.toolId}: ${describeRejection(row)}`))].slice(0, 8);
  return [`No tool/model can serve role "${role}" (capability "${capability}").`,
    ...reasons, "Check routing settings in Settings → Agents."].join(" ");
}
