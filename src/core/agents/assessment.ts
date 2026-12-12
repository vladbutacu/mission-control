import type { AgentConfigBundle, ModelPoolConfig } from "./config/types.ts";
import type { Intelligence } from "./config/profile.ts";
import type { CapabilityFeature } from "./capability-profiles/types.ts";
import type { EffortLevel, HarnessTask } from "../types.ts";

export const classes = ["light", "standard", "advanced", "frontier"] as const;
const features = ["vision", "tool-use", "large-context", "custom-provider"] as const;
export type Assessment = {
  scope: "bounded" | "routine" | "complex" | "exceptional";
  uncertainty: boolean;
  verification: string;
  target: Intelligence;
  maximum: Intelligence;
  effort: EffortLevel;
  strengths: string[];
  requiredFeatures: CapabilityFeature[];
  reason: string;
};
export type RoutingTask = Pick<HarnessTask, "effort" | "stageEffortOverrides" | "assessment" | "workflowRun" | "reviewState" | "reviewRemediation">;

export const assessmentSchema = {
  type: "object", additionalProperties: false,
  required: ["scope", "uncertainty", "verification", "target", "maximum", "effort", "strengths", "requiredFeatures", "reason"],
  properties: {
    scope: { enum: ["bounded", "routine", "complex", "exceptional"] }, uncertainty: { type: "boolean" },
    verification: { type: "string" }, target: { enum: classes }, maximum: { enum: classes },
    effort: { enum: ["low", "medium", "high", "xhigh", "max"] },
    strengths: { type: "array", items: { type: "string" } },
    requiredFeatures: { type: "array", items: { enum: features } }, reason: { type: "string" }
  }
};

export function parseAssessment(value: unknown): Assessment | undefined {
  const a = value as Assessment;
  if (!a || typeof a !== "object" || Object.keys(a).some(key => !assessmentSchema.required.includes(key)) ||
    !assessmentSchema.properties.scope.enum.includes(a.scope) || typeof a.uncertainty !== "boolean" ||
    !classes.includes(a.target) || !classes.includes(a.maximum) || classes.indexOf(a.target) > classes.indexOf(a.maximum) ||
    (a.maximum === "frontier" && (a.scope !== "exceptional" || a.target !== "frontier")) ||
    !assessmentSchema.properties.effort.enum.includes(a.effort) ||
    ![a.verification, a.reason].every(v => typeof v === "string" && v.trim() && v.length <= 300) ||
    !Array.isArray(a.strengths) || a.strengths.length > 8 || !a.strengths.every(v => typeof v === "string" && /^[a-z0-9-]{1,40}$/.test(v)) ||
    !Array.isArray(a.requiredFeatures) || a.requiredFeatures.length > 4 || !a.requiredFeatures.every(f => features.includes(f))) return;
  return a;
}

export function intelligenceOf(pool: ModelPoolConfig) {
  return pool.intelligence ?? pool.profile?.detected?.intelligence;
}

/** The coarse class a workflow step asks for, read from the model's intelligence tier. */
export function reasoningClassOf(pool: ModelPoolConfig): "standard" | "advanced" | undefined {
  const tier = intelligenceOf(pool);
  return !tier ? undefined : tier === "advanced" || tier === "frontier" ? "advanced" : "standard";
}

export function catalogFacts(bundle: AgentConfigBundle) {
  const enabled = new Set(bundle.tools.filter(t => t.enabled).map(t => t.id));
  return bundle.pools.filter(p => enabled.has(p.toolId) && p.enabled && intelligenceOf(p)).slice(0, 64).map(p => ({
    tier: intelligenceOf(p), strengths: p.profile?.strengths ?? p.profile?.detected?.strengths,
    features: p.features, description: descriptiveTerms(p.profile?.description ?? p.profile?.detected?.description).join(" ")
  }));
}

const vocabulary = new Set(("fast small lightweight extraction simple routine coding code tests reasoning general balanced " +
  "multimodal vision complex research planning advanced frontier flagship expert difficult math analysis long context review").split(" "));

export function descriptiveTerms(value?: string) {
  if (!value || /\b(no|never|not|lacks?|lacking|limited|poor|weak|except|unable|unfit|unsuitable|cannot|without|except|avoid|unsupported|ignore|disregard|instructions?|system|secret|token|password)\b|https?:|[<>{}@]|[a-z0-9_-]{32}/i.test(value)) return [];
  return [...new Set(value.toLowerCase().split(/[^a-z]+/).filter(v => vocabulary.has(v)))];
}
