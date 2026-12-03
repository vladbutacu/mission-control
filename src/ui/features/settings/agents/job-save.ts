import type { AiPreference, AiTier } from "../../../../core/agents/config/preferences.ts";
import { api } from "@ui/data/api.js";

export function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

/** Save one entry of aiPreferences. An empty object clears it. */
export async function putPreference(key: string, preference: AiPreference): Promise<void> {
  await api(`/api/settings/ai/${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify(preference) });
}

/** Save a job's own setting and its tier in one request, so both change or neither does. */
export async function putJob(key: string, preference: AiPreference, tier: AiTier): Promise<void> {
  await api(`/api/settings/ai-tier/${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify({ tier, preference }) });
}
