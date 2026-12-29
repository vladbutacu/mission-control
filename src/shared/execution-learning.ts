export const remediationNotice = "Mechanical checks failed. Re-running author with the failure attached.";

export type LearningCohort = { project: string; workflow: string; model: string; effort: string; complexity: string; class: string };

export type ExecutionLearning = {
  outcomes: {
    completed: number;
    accepted: number;
    priced: number;
    averageCost: number | null;
    timed: number;
    averageElapsedMs: number | null;
  };
  patterns: Array<{ category: string; runIds: string[]; taskIds: string[]; controlTaskIds: string[] }>;
  cohorts: Array<{ cohort: LearningCohort; runs: number; accepted: number; priced: number; timed: number }>;
  evidence: { operatorInterventions: number; verificationFailures: number };
};
