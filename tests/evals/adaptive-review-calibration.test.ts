import { readFile } from "node:fs/promises";
import path from "node:path";
import { parse as parseYaml } from "yaml";

import { validateWorkflow } from "../../src/core/workflows/validate.ts";
import { resolveReviewPolicy } from "../../src/core/workflows/review-policy.ts";

interface CalibrationCase {
  id: string;
  source: "historical_summary" | "derived_policy_archetype";
  input: { title: string; description: string };
  workflowId: string;
  historicalOperatorLabel?: "plan_and_final" | "final_only" | "investigate";
  labelBasis?: string;
  classifierPreferenceExpected?: "plan_and_final" | "final_only" | "investigate";
  expectationBasis?: "user_policy_category" | "design_recommendation";
  effectivePolicyExpected?: "plan_and_final" | "final_only" | "investigate";
}

async function loadCases(): Promise<CalibrationCase[]> {
  const file = path.join(process.cwd(), "tests/evals/fixtures/adaptive-review-calibration.json");
  return JSON.parse(await readFile(file, "utf8")) as CalibrationCase[];
}

async function loadProjectBoundCases(): Promise<Array<{
  id: string;
  projectName: string;
  workflowId: string;
  input: { title: string; description: string };
  targetPaths: string[];
}>> {
  const file = path.join(process.cwd(), "tests/evals/fixtures/adaptive-review-calibration-project-bound.json");
  return JSON.parse(await readFile(file, "utf8")) as Array<{
    id: string;
    projectName: string;
    workflowId: string;
    input: { title: string; description: string };
    targetPaths: string[];
  }>;
}

async function bundledWorkflow(id: string) {
  const file = path.join(process.cwd(), "workflows", `${id}.yml`);
  return validateWorkflow(parseYaml(await readFile(file, "utf8")));
}

describe("adaptive review calibration fixture", () => {
  it("keeps historical operator labels separate from derived-policy archetypes", async () => {
    const cases = await loadCases();
    const historical = cases.filter((item) => item.source === "historical_summary");
    const derived = cases.filter((item) => item.source === "derived_policy_archetype");

    expect(historical).toHaveLength(5);
    expect(historical.map((item) => item.historicalOperatorLabel)).toEqual([
      "final_only",
      "investigate",
      "plan_and_final",
      "final_only",
      "plan_and_final"
    ]);
    expect(historical.every((item) => item.labelBasis === "retrospective_operator_label_on_anonymized_summary")).toBe(true);
    expect(derived.every((item) => item.historicalOperatorLabel === undefined)).toBe(true);
    expect(derived.map((item) => item.classifierPreferenceExpected)).toEqual([
      "plan_and_final",
      "final_only",
      "investigate"
    ]);
    expect(derived.map((item) => item.expectationBasis)).toEqual([
      "user_policy_category",
      "user_policy_category",
      "design_recommendation"
    ]);
    expect(derived.map((item) => item.effectivePolicyExpected)).toEqual([
      "plan_and_final",
      "final_only",
      "investigate"
    ]);
  });

  it("maps the derived-policy archetypes through the workflow resolver", async () => {
    const cases = (await loadCases()).filter((item) => item.source === "derived_policy_archetype");
    const feature = await bundledWorkflow("code-feature");
    const bugfix = await bundledWorkflow("bugfix");
    const resolved = cases.map((item) => {
      const workflow = item.workflowId === "code-feature" ? feature : bugfix;
      const recommendation = item.effectivePolicyExpected === "final_only"
        ? { mode: "final_only" as const, reason: "The task is tightly scoped.", openDecision: null, uncertainty: null }
        : undefined;
      const policy = resolveReviewPolicy(workflow, {
        version: 1,
        reviewPreference: item.classifierPreferenceExpected === "plan_and_final" ? "plan_and_final" : "auto",
        ...(recommendation ? { recommendation } : {})
      });
      return policy?.mode ?? null;
    });

    expect(resolved).toEqual(cases.map((item) => item.effectivePolicyExpected));
  });

  it("keeps a classifier's final-only recommendation from waiving a mandatory plan gate", async () => {
    const feature = await bundledWorkflow("code-feature");
    const policy = resolveReviewPolicy(feature, {
      version: 1,
      reviewPreference: "auto",
      recommendation: {
        mode: "final_only",
        reason: "The classifier considers the scope clear.",
        openDecision: null,
        uncertainty: null
      }
    });

    expect(policy).toMatchObject({ mode: "plan_and_final", source: "workflow", mandatory: true });
  });

  it("keeps the stronger project-bound prompt fixture anonymized and unlabeled", async () => {
    const cases = await loadProjectBoundCases();
    expect(cases.map((item) => item.targetPaths.length)).toEqual([1, 3, 1, 1, 1]);
    expect(cases.every((item) => item.projectName === "anonymized project")).toBe(true);
    expect(cases.every((item) => item.targetPaths.every((target) => /^(src\/target-\d+\.ts|docs\/target-\d+\.md)$/.test(target)))).toBe(true);
    expect(JSON.stringify(cases).toLowerCase()).not.toMatch(/label|expected|preference/);
  });
});
