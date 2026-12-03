import {
  AI_OPERATIONS, defaultJobTier, effectiveAiPreference, jobTier, type AiPreference, type AiTier
} from "../../../../core/agents/config/preferences.ts";
import type { AgentConfigBundle, ModelPoolConfig } from "../../../../core/agents/config/types.ts";
import type { HarnessSettings } from "../../../../core/settings.ts";
import type { AutonomyJob } from "@ui/app/types.js";

export const TIER_NAME: Record<AiTier, string> = { main: "Main agent", light: "Light jobs" };

/** Where one part of a job's agent comes from. */
export type Source = "job" | "light" | "main";

export interface Resolved {
  tier: AiTier;
  toolId: string;
  toolName: string;
  model: string;
  /** Null when the tool has no effort setting. */
  effort: string | null;
  /** A saved model that the tool's override supersedes: shown as "Automatic model", never as in use. */
  unavailable: boolean;
  from: { tool: Source; model: Source; effort: Source };
}

/** A tag only where the pool data knows it: never guess "paid" from the default tier. */
export function modelTag(pool: ModelPoolConfig): "local" | "free" | "paid" | null {
  if (pool.identity?.provider === "local") return "local";
  if (pool.cost === "free" || pool.tier === "free") return "free";
  return pool.cost === "metered" ? "paid" : null;
}

export function modelLabel(pool: ModelPoolConfig): string {
  const tag = modelTag(pool);
  return tag && !pool.displayName.toLowerCase().includes(`(${tag})`) ? `${pool.displayName} (${tag})` : pool.displayName;
}

/** What a job uses now and where each part comes from. `operation` may be a pseudo key with its tier in `settings`. */
export function resolveJob(
  settings: HarnessSettings,
  config: AgentConfigBundle,
  operation: string,
  hiddenPoolIds: ReadonlySet<string> = new Set()
): Resolved {
  const tier = jobTier(settings, operation);
  const own = settings.aiPreferences?.[operation];
  const light = tier === "light" ? settings.aiPreferences?.["light"] : undefined;
  const choice = effectiveAiPreference(settings, config, operation);
  const tool = config.tools.find((entry) => entry.id === choice.toolId);
  const found = config.pools.find((entry) => entry.id === choice.modelPoolId);
  const unavailable = Boolean(found && hiddenPoolIds.has(found.id));
  const pool = unavailable ? undefined : found;
  const toolFrom: Source = own?.toolId ? "job" : light?.toolId ? "light" : "main";
  const modelFrom: Source = !choice.modelPoolId ? toolFrom
    : own?.modelPoolId === choice.modelPoolId ? "job" : light?.modelPoolId === choice.modelPoolId ? "light" : "main";
  const effortFrom: Source = own?.effort ? "job" : light?.effort ? "light" : "main";
  return {
    tier,
    toolId: choice.toolId,
    toolName: tool?.displayName ?? choice.toolId,
    model: pool ? modelLabel(pool) : unavailable || !choice.modelPoolId ? "Automatic model" : choice.modelPoolId,
    unavailable,
    effort: tool?.supportsEffort ? choice.effort ?? "Provider default" : null,
    from: { tool: toolFrom, model: modelFrom, effort: effortFrom }
  };
}

/** The values of a whole tier, as a job with no setting of its own would get them. */
export function resolveTier(
  settings: HarnessSettings,
  config: AgentConfigBundle,
  tier: AiTier,
  hiddenPoolIds: ReadonlySet<string> = new Set()
): Resolved {
  const probe = "tier-probe";
  const { [probe]: _ignored, ...preferences } = settings.aiPreferences ?? {};
  return resolveJob({ ...settings, aiPreferences: preferences, aiJobTiers: { [probe]: tier } }, config, probe, hiddenPoolIds);
}

/** The warning shown with a model that was set but cannot be used. */
export const UNAVAILABLE_MODEL = "Saved model is unavailable";

const SOURCE_WORD: Record<Source, string> = { job: "set here", light: "Light jobs", main: "Main agent" };

/** One short line, or two: which parts come from where. */
export function sourceLines(from: Resolved["from"], hasEffort: boolean): string[] {
  const parts: Array<[string, Source]> = [["agent", from.tool], ["model", from.model]];
  if (hasEffort) parts.push(["effort", from.effort]);
  const groups = new Map<Source, string[]>();
  for (const [name, source] of parts) groups.set(source, [...(groups.get(source) ?? []), name]);
  if (groups.size === 1) {
    const [source] = [...groups.keys()];
    return [source === "job" ? `${hasEffort ? "Agent, model and effort" : "Agent and model"} set here` : `From ${SOURCE_WORD[source!]}`];
  }
  return [...groups].map(([source, names]) => {
    const text = names.join(" and ");
    return `${text.charAt(0).toUpperCase()}${text.slice(1)} ${source === "job" ? "set here" : `from ${SOURCE_WORD[source]}`}`;
  });
}

export interface JobInfo { key: string; title: string; project?: string; short: string }

const SHORT: Record<string, string> = {
  intake: "ticket classification",
  quickstarts: "quick starts",
  "quality-gate": "quality gates",
  "merge-request": "PR drafting",
  "turn-evolution-review": "turn evolution review",
  "project-self-improvement": "self-improvement",
  "project-operational-triage": "triage",
  "doc-gardening": "doc gardening"
};
const AGENT_JOB_IDS = new Set(["doc-gardening", "turn-evolution-review", "project-operational-triage", "project-self-improvement"]);

/**
 * Every job that has a tier. The agent terminal has no setting here; it runs on the Main agent.
 * A terminal setting saved earlier is still honoured, so it is listed as an exception.
 */
export function aiJobs(autonomyJobs: AutonomyJob[] | undefined, settings: HarnessSettings): JobInfo[] {
  const apps = Object.entries(AI_OPERATIONS).filter(([key]) => key !== "terminal" || settings.aiPreferences?.["terminal"])
    .map(([key, title]): JobInfo => ({ key, title, short: SHORT[key] ?? title.toLowerCase() }));
  const background = (autonomyJobs ?? []).filter((job) => job.instructions || AGENT_JOB_IDS.has(job.id))
    .map((job): JobInfo => ({
      key: job.scopeId ? `autonomy:${job.scopeId}:${job.id}` : `autonomy:${job.id}`,
      title: job.title,
      ...(job.scopeLabel ? { project: job.scopeLabel } : {}),
      short: SHORT[job.id] ?? job.title.toLowerCase()
    }));
  return [...apps, ...background];
}

export function jobName(job: JobInfo): string {
  return job.project ? `${job.title} · ${job.project}` : job.title;
}

/** A job is an exception when it has a setting of its own or runs on the other tier. */
export function isException(settings: HarnessSettings, key: string): boolean {
  const own: AiPreference | undefined = settings.aiPreferences?.[key];
  return Boolean(own && Object.keys(own).length) || jobTier(settings, key) !== defaultJobTier(key);
}

/** "Runs: ticket classification, quick starts, +3" for one tier. */
export function runsLine(settings: HarnessSettings, jobs: JobInfo[], tier: AiTier): string {
  const onTier = jobs.filter((job) => jobTier(settings, job.key) === tier);
  const shown = [...new Set(onTier.map((job) => job.short))].slice(0, 2);
  const more = onTier.filter((job) => !shown.includes(job.short)).length;
  if (!onTier.length) return "Runs: nothing yet";
  return `Runs: ${shown.join(", ")}${more ? `, +${more}` : ""}`;
}
