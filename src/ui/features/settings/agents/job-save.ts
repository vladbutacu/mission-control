import type { AiPreference, AiTier } from "../../../../core/agents/config/preferences.ts";
import { api } from "@ui/data/api.js";

export function refresh(): void {
  document.dispatchEvent(new CustomEvent("harness:refresh"));
}

/** Save one entry of aiPreferences. An empty object clears it. */
export async function putPreference(key: string, preference: AiPreference): Promise<void> {
  await api(`/api/settings/ai/${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify(preference) });
}

/** Run a job on a tier. Saving the tier the job has by default removes the entry. */
export async function putTier(key: string, tier: AiTier): Promise<void> {
  await api(`/api/settings/ai-tier/${encodeURIComponent(key)}`, { method: "PUT", body: JSON.stringify({ tier }) });
}
