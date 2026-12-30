import os from "node:os";
import path from "node:path";
import { readFile } from "node:fs/promises";

import { ACTIVITY_THRESHOLDS, type ActivityThresholds } from "./tasks/activity.ts";
import { readJsonFile, updateJsonFile } from "./infra/fs.ts";
import { ensureRepositoryReady } from "./bootstrap/repository.ts";
import type { AiPreference, AiTier } from "./agents/config/preferences.ts";
import type { ToolId } from "./types.ts";

export type HarnessTheme = "dark" | "light";

export interface HarnessSettings {
  /** Agent used for all automated harness turns unless a per-stage override is set. */
  defaultAgent: ToolId;
  /** Per-job overrides, plus `default` (Main agent model and effort) and `light` (the Light jobs tier). */
  aiPreferences?: Record<string, AiPreference>;
  /** Jobs moved to the other tier; a job not listed keeps the tier the code gives it. */
  aiJobTiers?: Record<string, AiTier>;
  /** UI stall / long-run warning thresholds. */
  activityThresholds: ActivityThresholds;
  /** UI color theme. */
  theme: HarnessTheme;
  /** Root directory scanned for @ target completion (repos, projects). */
  projectsRoot: string;
}

/** Portable default before settings.json exists; override with HARNESS_PROJECTS_ROOT. */
export function defaultProjectsRoot(): string {
  const fromEnv = process.env["HARNESS_PROJECTS_ROOT"]?.trim();
  if (fromEnv) return expandSettingsPath(fromEnv);
  return path.join(os.homedir(), "repos");
}

export function expandSettingsPath(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return defaultProjectsRoot();
  if (trimmed.startsWith("~/")) return path.join(os.homedir(), trimmed.slice(2));
  return path.resolve(trimmed);
}

export const DEFAULT_HARNESS_SETTINGS: HarnessSettings = {
  defaultAgent: "grok",
  activityThresholds: { ...ACTIVITY_THRESHOLDS },
  theme: "dark",
  projectsRoot: defaultProjectsRoot()
};

const VALID_THEMES = new Set<HarnessTheme>(["dark", "light"]);

function settingsPath(root: string): string {
  return path.join(root, "data", "state", "settings.json");
}

function normalizeActivityThresholds(raw: Partial<ActivityThresholds> | undefined): ActivityThresholds {
  const staleMs = Number(raw?.staleMs);
  const longRunMs = Number(raw?.longRunMs);
  return {
    staleMs:
      Number.isFinite(staleMs) && staleMs >= 30_000
        ? Math.floor(staleMs)
        : DEFAULT_HARNESS_SETTINGS.activityThresholds.staleMs,
    longRunMs:
      Number.isFinite(longRunMs) && longRunMs >= 60_000
        ? Math.floor(longRunMs)
        : DEFAULT_HARNESS_SETTINGS.activityThresholds.longRunMs
  };
}

function normalizeSettings(raw: Partial<HarnessSettings> | null | undefined): HarnessSettings {
  const agent =
    typeof raw?.defaultAgent === "string" && raw.defaultAgent.trim()
      ? raw.defaultAgent.trim()
      : DEFAULT_HARNESS_SETTINGS.defaultAgent;

  const theme = typeof raw?.theme === "string" ? (raw.theme.trim() as HarnessTheme) : DEFAULT_HARNESS_SETTINGS.theme;
  if (!VALID_THEMES.has(theme)) {
    throw new Error(`Invalid theme "${String(raw?.theme)}".`);
  }

  const projectsRoot =
    typeof raw?.projectsRoot === "string" && raw.projectsRoot.trim()
      ? expandSettingsPath(raw.projectsRoot)
      : defaultProjectsRoot();

  return {
    defaultAgent: agent,
    ...(raw?.aiPreferences ? { aiPreferences: raw.aiPreferences } : {}),
    ...(raw?.aiJobTiers && Object.keys(raw.aiJobTiers).length ? { aiJobTiers: raw.aiJobTiers } : {}),
    activityThresholds: normalizeActivityThresholds(raw?.activityThresholds),
    theme,
    projectsRoot
  };
}

export async function loadHarnessSettings(root: string): Promise<HarnessSettings> {
  await ensureRepositoryReady(root);
  return readStoredSettings(root);
}

export async function readStoredSettings(root: string): Promise<HarnessSettings> {
  const stored = await readJsonFile<Partial<HarnessSettings> | null>(root, settingsPath(root), null);
  if (!stored) return { ...DEFAULT_HARNESS_SETTINGS };
  return normalizeSettings(stored);
}

export async function readStoredSettingsStrict(root: string): Promise<HarnessSettings> {
  const stored: unknown = JSON.parse(await readFile(settingsPath(root), "utf8"));
  if (!stored || typeof stored !== "object" || Array.isArray(stored)) throw new Error("Invalid settings store");
  const thresholds = (stored as Record<string, unknown>)["activityThresholds"];
  if (thresholds !== undefined && (!thresholds || typeof thresholds !== "object" || Array.isArray(thresholds))) {
    throw new Error("Invalid activity thresholds");
  }
  if (thresholds) {
    const values = thresholds as Record<string, unknown>;
    for (const [key, minimum] of [["staleMs", 30_000], ["longRunMs", 60_000]] as const) {
      const value = values[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isFinite(value) || value < minimum)) {
        throw new Error("Invalid activity thresholds");
      }
    }
  }
  return normalizeSettings(stored as Partial<HarnessSettings>);
}

export async function changeHarnessSettings(
  root: string,
  change: (current: HarnessSettings) => HarnessSettings | Promise<HarnessSettings>
): Promise<HarnessSettings> {
  await ensureRepositoryReady(root);
  return updateJsonFile(root, settingsPath(root), DEFAULT_HARNESS_SETTINGS, async (stored) =>
    normalizeSettings(await change(normalizeSettings(stored)))
  );
}

export async function updateHarnessSettings(
  root: string,
  patch: Partial<HarnessSettings>
): Promise<HarnessSettings> {
  return changeHarnessSettings(root, (current) => {
    const aiPreferences = { ...current.aiPreferences };
    if (patch.defaultAgent && patch.defaultAgent !== current.defaultAgent) {
      // A model saved for the old Main agent does not fit the new one. Light jobs with their own agent keep theirs.
      for (const key of ["default", "light"]) {
        const saved = aiPreferences[key];
        if (!saved?.modelPoolId || saved.toolId) continue;
        const { modelPoolId: _model, ...rest } = saved;
        if (Object.keys(rest).length) aiPreferences[key] = rest;
        else delete aiPreferences[key];
      }
    }
    return {
      ...current,
      ...patch,
      ...(current.aiPreferences ? { aiPreferences } : {}),
      activityThresholds: patch.activityThresholds
        ? normalizeActivityThresholds({ ...current.activityThresholds, ...patch.activityThresholds })
        : current.activityThresholds
    };
  });
}
