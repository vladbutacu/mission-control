import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { classes, intelligenceOf, descriptiveTerms } from "./assessment.ts";
import type { ModelPoolConfig } from "./config/types.ts";
import { loadHarnessSettings } from "../settings.ts";
import { createOperationRunner } from "../../runners/operation-runner.ts";

export async function assessCatalog(pools: ModelPoolConfig[], classify: (prompt: string) => Promise<string>) {
  const candidates = pools.flatMap(pool => {
    const detected = pool.profile?.detected;
    if (!pool.enabled || intelligenceOf(pool) || detected?.confidence) return [];
    const terms = descriptiveTerms(detected?.description ?? pool.profile?.description);
    return terms.length >= 2 ? [{ pool, terms }] : [];
  }).slice(0, 32);
  if (!candidates.length) return [];
  const prompt = "Classify model capabilities from descriptive terms only. Light handles extraction, standard handles routine coding, " +
    "advanced handles complex planning and review, frontier handles exceptional reasoning. Omit ambiguous cases. " +
    "Return only a JSON array of {index, intelligence, confidence, evidence, strengths}. Use lowercase tiers, high or medium confidence, " +
    "one verbatim evidence term and a list of supported strength terms. No tools. " +
    JSON.stringify(candidates.map(({ terms }, index) => ({ index, terms })));
  const reply: unknown = JSON.parse(await classify(prompt));
  if (!Array.isArray(reply)) return [];
  const updates: ModelPoolConfig[] = [];
  const seen = new Set<number>();
  for (const row of reply) {
    if (!row || !Number.isInteger(row.index) || seen.has(row.index) || !classes.includes(row.intelligence) ||
      !["high", "medium"].includes(row.confidence) || !Array.isArray(row.strengths) ||
      Object.keys(row).some(key => !["index", "intelligence", "confidence", "evidence", "strengths"].includes(key))) continue;
    const candidate = candidates[row.index];
    if (!candidate || !candidate.terms.includes(row.evidence) ||
      !row.strengths.every((s: string) => candidate.terms.includes(s))) continue;
    seen.add(row.index);
    const { pool } = candidate;
    updates.push({ ...pool, profile: { ...pool.profile, version: 1, detected: {
      ...pool.profile?.detected, confidence: row.confidence, evidence: "Classifier · " + row.evidence,
      ...(row.confidence === "high" ? { intelligence: row.intelligence } : {}), strengths: row.strengths
    } } });
  }
  return updates;
}

export async function classifyConfiguredModels(root: string, pools: ModelPoolConfig[]) {
  const settings = await loadHarnessSettings(root);
  if (!settings.aiPreferences?.["intake"]?.modelPoolId && !settings.aiPreferences?.["light"]?.modelPoolId) return [];
  return assessCatalog(pools, async prompt => {
    const cwd = await mkdtemp(path.join(tmpdir(), "mc-catalog-"));
    try {
      const { runner, effort } = await createOperationRunner(root, "intake", { cwd });
      const timestamp = new Date().toISOString();
      const timer = setTimeout(() => runner.abort(), 60_000);
      try {
        const result = await runner.runTurn({ mode: "classify", cwd, turnNumber: 1, prompt,
          task: { id: crypto.randomUUID(), title: "Model classification", description: "Assess catalog terms",
            source: "intake", agent: runner.agent, ...(effort ? { effort } : {}), links: [], targets: [],
            messages: [], createdAt: timestamp, updatedAt: timestamp } });
        return result.exitCode === 0 ? result.reply : "[]";
      } finally {
        clearTimeout(timer);
      }
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  }).catch(() => []);
}
