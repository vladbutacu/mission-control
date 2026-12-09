import type { HarnessMessage, HarnessRun, HarnessTask, WorkflowRun } from "@ui/app/types.js";

/**
 * Eleven made-up tickets: one for each group on Home, one more open ticket for atlas-docs, and one finished ticket.
 * Times are relative to `now`, so the demo never looks stale.
 */
export interface DemoTickets {
  tasks: HarnessTask[];
  runs: HarnessRun[];
  inflightTaskIds: string[];
}

const MODEL_POOL: Record<string, string> = { claude: "claude-sonnet", codex: "codex-code", kiro: "kiro-auto" };

const PR_URL = (n: number, repo: string) => `https://github.com/example-org/${repo}/pull/${n}`;

export function demoTickets(now: number): DemoTickets {
  const ago = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

  const approved = (stepId: string, minutes: number) => ({ stepId, status: "approved", approvedAt: ago(minutes) });
  const msg = (id: string, author: HarnessMessage["author"], body: string, minutes: number, stepId?: string): HarnessMessage => ({
    id,
    author,
    body,
    createdAt: ago(minutes),
    ...(stepId ? { stepId } : {})
  });
  const flow = (run: Pick<WorkflowRun, "workflowId" | "currentStepId" | "completedSteps"> & Partial<WorkflowRun>): WorkflowRun => ({
    stepApprovals: {},
    executionPolicy: { version: 1, reviewPreference: "auto" },
    ...run
  });
  const mk = (run: Partial<HarnessRun> & Pick<HarnessRun, "id" | "taskId" | "taskTitle" | "agent" | "status" | "startedAt" | "stepId">): HarnessRun => ({
    artifacts: ["prompt.md"],
    modelPoolId: MODEL_POOL[run.agent] ?? "claude-sonnet",
    effort: "medium",
    ...run
  });

  const rateLimitPlan = [
    "## Plan: rate limiting for the public API",
    "",
    "**Goal.** Stop one client from using all the capacity. Return `429` with a `Retry-After` header.",
    "",
    "### Steps",
    "1. Add a token-bucket limiter in `src/http/rate-limit.ts`, keyed by API key (falls back to IP).",
    "2. Mount it before the router in `src/http/app.ts`. Health checks skip it.",
    "3. Read the limits from config: 120 requests per minute, burst of 30.",
    "4. Add tests for the limit, the reset and the `Retry-After` value.",
    "",
    "### Out of scope",
    "Per-route limits and a shared store for several instances. Both can follow if you want them."
  ].join("\n");

  const tasks: HarnessTask[] = [
    // 1. Approve plan
    {
      id: "7f3a91c2",
      title: "Add rate limiting to the public API",
      description: "One client with a runaway script slowed everyone down last week. Add a per-key limit.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [
        msg("m1a", "operator", "One client with a runaway script slowed everyone down last week. Add a per-key rate limit to the public API.", 52),
        msg("m1b", "agent", "I read the router and the middleware. The plan is ready for your review.", 14, "plan_gate")
      ],
      workflowRun: flow({
        workflowId: "code-feature", currentStepId: "plan_gate", completedSteps: ["plan"],
        stepRuns: { plan: ["run-rate-limit-plan"] },
        reviewPolicy: { mode: "plan_and_final", reason: "The change touches every request.", openDecision: null, uncertainty: null, source: "workflow", mandatory: true, revision: 1, gateStepId: "plan_gate", implementationStepId: "implement", planningStepId: "plan" },
        planArtifacts: [{ version: 1, content: rateLimitPlan, runId: "run-rate-limit-plan", stepId: "plan", createdAt: ago(14), references: ["src/http/app.ts", "src/http/middleware.ts"] }],
        planDecision: { version: 1, policyRevision: 1, reason: "The change touches every request.", openDecision: null, status: "pending", createdAt: ago(14) }
      }),
      createdAt: ago(52), updatedAt: ago(14), projectId: "proj-northwind", approvedAt: ago(51), turnCount: 1, effort: "medium"
    },
    // 2. Review deliverable
    {
      id: "2b8e5d40",
      title: "Write the 0.17 upgrade guide",
      description: "Summarise what changed for people upgrading from 0.16 and what they must do.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [
        msg("m2a", "operator", "Write the upgrade guide for 0.17. Keep it to one page.", 190),
        msg("m2b", "agent", "The guide is saved as a deliverable. It lists 4 breaking changes with a fix for each.", 35, "draft_docs")
      ],
      workflowRun: flow({
        workflowId: "docs-update", currentStepId: "handoff", completedSteps: ["docs_scope", "draft_docs", "review", "handoff"],
        stepApprovals: { draft_docs: approved("draft_docs", 120) }
      }),
      resolution: "completed", completedAt: ago(33),
      artifactHandoff: { version: 1, runId: "run-upgrade-guide", stepId: "draft_docs", file: "summary.md", status: "pending", createdAt: ago(34) },
      createdAt: ago(190), updatedAt: ago(33), projectId: "proj-atlas", approvedAt: ago(185), turnCount: 2, effort: "medium"
    },
    // 3. Review pull request
    {
      id: "c41d07ae",
      title: "Fix double charge on retried checkout",
      description: "A retried checkout request creates a second charge. Reuse the idempotency key.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [
        msg("m3a", "operator", "Customers are charged twice when the checkout request is retried. Please fix it.", 300),
        msg("m3b", "agent", "Fixed. The retry now reuses the first idempotency key. 3 tests added. PR #482 is open.", 41, "fix")
      ],
      workflowRun: flow({
        workflowId: "bugfix", currentStepId: "review", completedSteps: ["investigate", "plan_gate", "fix", "create_merge_request", "resolve_conflicts"],
        stepApprovals: { fix: approved("fix", 200) }
      }),
      mergeRequest: { provider: "github", url: PR_URL(482, "northwind-api"), number: 482, state: "open", checkedAt: ago(5) },
      forgeReview: { provider: "github", number: 482, url: PR_URL(482, "northwind-api"), status: "ready", headRevision: "9f3c2a1", draft: false, checkedAt: ago(5) },
      branch: "fix/checkout-idempotency", repoPath: "/work/northwind-api", pushedAt: ago(45), commitCount: 2, reviewState: "approved", reviewRounds: 1,
      createdAt: ago(300), updatedAt: ago(41), projectId: "proj-northwind", approvedAt: ago(290), turnCount: 3, effort: "high"
    },
    // 4. Merge
    {
      id: "91e6b3f8",
      title: "Dark mode for the settings page",
      description: "The settings page ignores the theme. Use the shared tokens.",
      agent: "codex", source: "manual", links: [], targets: [],
      messages: [
        msg("m4a", "operator", "The settings page stays white in dark mode. Fix it with the shared tokens.", 600),
        msg("m4b", "agent", "Done. Review passed. PR #231 is ready to merge.", 90, "implement_ui")
      ],
      workflowRun: flow({
        workflowId: "frontend-ui-change", currentStepId: "handoff",
        completedSteps: ["ux_scope", "implementation_plan", "implement_ui", "create_merge_request", "resolve_conflicts", "review", "handoff"],
        stepApprovals: { implement_ui: approved("implement_ui", 420) }
      }),
      mergeRequest: { provider: "github", url: PR_URL(231, "lumen-web"), number: 231, state: "open", checkedAt: ago(10) },
      branch: "feat/settings-dark-mode", repoPath: "/work/lumen-web", pushedAt: ago(100), commitCount: 3, reviewState: "approved", reviewRounds: 1,
      createdAt: ago(600), updatedAt: ago(90), projectId: "proj-lumen", approvedAt: ago(590), turnCount: 4, effort: "medium"
    },
    // 5. Reply
    {
      id: "5a02c7d1",
      title: "Speed up the product search page",
      description: "Search feels slow on phones.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [
        msg("m5a", "operator", "Search feels slow on phones. Can you make it faster?", 25),
        msg("m5b", "agent", "Before I plan this, which matters more: the first result showing sooner, or the whole page loading sooner? Also, do you have a target in milliseconds?", 6, "ux_scope")
      ],
      workflowRun: flow({
        workflowId: "frontend-ui-change", currentStepId: "ux_scope", completedSteps: [],
        planQuestion: "Which matters more, seeing the first result sooner or loading the whole page sooner?"
      }),
      createdAt: ago(25), updatedAt: ago(6), projectId: "proj-lumen", approvedAt: ago(24), turnCount: 1, effort: "medium"
    },
    // 6. Blocked
    {
      id: "e83f1b69",
      title: "Upgrade the Postgres client to v9",
      description: "Move to the new client and fix the type errors.",
      agent: "codex", source: "manual", links: [], targets: [],
      messages: [
        msg("m6a", "operator", "Upgrade the Postgres client to v9 and fix whatever breaks.", 130),
        msg("m6b", "system", "The run stopped: the agent provider reported exhausted usage or billing limits.", 70, "implement")
      ],
      workflowRun: flow({
        workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan", "plan_gate"],
        stepApprovals: { plan_gate: approved("plan_gate", 110) }
      }),
      blockedReason: "usage limit reached: the agent provider reported exhausted usage or billing limits",
      branch: "chore/pg-client-9", repoPath: "/work/northwind-api",
      createdAt: ago(130), updatedAt: ago(70), projectId: "proj-northwind", approvedAt: ago(125), startedAt: ago(115), turnCount: 2, effort: "high"
    },
    // 7. Stalled (running, no activity for a while)
    {
      id: "3d7c4a95",
      title: "Move invoices to the new PDF renderer",
      description: "Swap the old renderer for the new one and compare the output.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [msg("m7a", "operator", "Move invoice PDFs to the new renderer. The layout must stay the same.", 60)],
      workflowRun: flow({
        workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan", "plan_gate"],
        stepApprovals: { plan_gate: approved("plan_gate", 50) }
      }),
      branch: "feat/pdf-renderer", repoPath: "/work/northwind-api", runId: "run-pdf-renderer",
      createdAt: ago(60), updatedAt: ago(14), projectId: "proj-northwind", approvedAt: ago(55), startedAt: ago(30), lastProgressAt: ago(14),
      currentActivity: "running the invoice snapshot tests", turnCount: 1, effort: "high"
    },
    // 8. Running (live)
    {
      id: "b6190e2c",
      title: "Add CSV export to the reports table",
      description: "A button above the table that downloads the visible rows.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [msg("m8a", "operator", "Add a CSV export button to the reports table. It should export the rows that are visible.", 12)],
      workflowRun: flow({
        workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan", "plan_gate"],
        stepApprovals: { plan_gate: approved("plan_gate", 9) }
      }),
      branch: "feat/reports-csv", repoPath: "/work/lumen-web", runId: "run-csv-export",
      createdAt: ago(12), updatedAt: ago(0.3), projectId: "proj-lumen", approvedAt: ago(10), startedAt: ago(5), lastProgressAt: ago(0.2),
      currentActivity: "editing src/reports/export.ts", turnCount: 1, effort: "medium"
    },
    // 9. Paused
    {
      id: "48a5d3e7",
      title: "Remove unused feature flags",
      description: "Delete flags that have been on for more than 90 days.",
      agent: "kiro", source: "manual", links: [], targets: [],
      messages: [msg("m9a", "operator", "Delete the feature flags that have been fully on for 90 days or more.", 400)],
      workflowRun: flow({
        workflowId: "code-feature", currentStepId: "implement", completedSteps: ["plan", "plan_gate"],
        stepApprovals: { plan_gate: approved("plan_gate", 380) }
      }),
      pausedAt: ago(240), branch: "chore/flags", repoPath: "/work/northwind-api",
      createdAt: ago(400), updatedAt: ago(240), projectId: "proj-northwind", approvedAt: ago(390), startedAt: ago(370), turnCount: 1, effort: "medium"
    },
    // 11. Open work in atlas-docs, so its rail count and its ticket list agree
    {
      id: "d49a7e03",
      title: "Refresh the quickstart screenshots",
      description: "The screenshots in the quickstart show the old menu.",
      agent: "claude", source: "manual", links: [], targets: [],
      messages: [msg("m11a", "operator", "The quickstart screenshots show the old menu. Update the text that points at them.", 9)],
      workflowRun: flow({
        workflowId: "docs-update", currentStepId: "draft_docs", completedSteps: ["docs_scope"],
        stepApprovals: {}
      }),
      branch: "docs/quickstart-shots", repoPath: "/work/atlas-docs", runId: "run-quickstart-shots",
      createdAt: ago(9), updatedAt: ago(0.5), projectId: "proj-atlas", approvedAt: ago(8), startedAt: ago(3), lastProgressAt: ago(0.4),
      currentActivity: "editing docs/quickstart.md", turnCount: 1, effort: "medium"
    },
    // 10. Finished and merged
    {
      id: "f02c8b16",
      title: "Fix the quickstart command in the README",
      description: "The install command had a typo.",
      agent: "codex", source: "manual", links: [], targets: [],
      messages: [msg("m10a", "operator", "The quickstart install command in the README has a typo.", 2900)],
      workflowRun: flow({
        workflowId: "bugfix", currentStepId: "handoff",
        completedSteps: ["investigate", "plan_gate", "fix", "create_merge_request", "resolve_conflicts", "review", "handoff"]
      }),
      resolution: "completed", completedAt: ago(2800),
      mergeRequest: { provider: "github", url: PR_URL(118, "atlas-docs"), number: 118, state: "merged", mergedAt: ago(2790), checkedAt: ago(2790) },
      branch: "fix/readme-typo", repoPath: "/work/atlas-docs", pushedAt: ago(2850), commitCount: 1,
      createdAt: ago(2900), updatedAt: ago(2790), projectId: "proj-atlas", approvedAt: ago(2895), turnCount: 2, effort: "low"
    }
  ];

  // An operator message belongs to the step of the reply that follows it (or the current step).
  for (const task of tasks) {
    // Name the agent and model on the step the ticket is at, so the Agent and model row is never empty.
    const at = task.workflowRun?.currentStepId;
    if (at) {
      task.stageAgentOverrides = { [at]: task.agent, ...task.stageAgentOverrides };
      task.stageModelPoolOverrides = { [at]: MODEL_POOL[task.agent] ?? "claude-sonnet", ...task.stageModelPoolOverrides };
    }
    let step = at;
    for (const message of [...task.messages].reverse()) {
      if (message.stepId) step = message.stepId;
      else if (message.author === "operator" && step) message.stepId = step;
    }
  }

  const runs: HarnessRun[] = [
    mk({ id: "run-rate-limit-plan", taskId: "7f3a91c2", taskTitle: "Add rate limiting to the public API", agent: "claude", status: "completed", startedAt: ago(20), completedAt: ago(14), stepId: "plan", exitCode: 0 }),
    mk({ id: "run-upgrade-guide", taskId: "2b8e5d40", taskTitle: "Write the 0.17 upgrade guide", agent: "claude", status: "completed", startedAt: ago(60), completedAt: ago(34), stepId: "draft_docs", exitCode: 0, artifacts: ["prompt.md", "summary.md"] }),
    mk({ id: "run-double-charge", taskId: "c41d07ae", taskTitle: "Fix double charge on retried checkout", agent: "claude", status: "completed", startedAt: ago(120), completedAt: ago(48), stepId: "fix", exitCode: 0, effort: "high" }),
    mk({ id: "run-settings-dark", taskId: "91e6b3f8", taskTitle: "Dark mode for the settings page", agent: "codex", status: "completed", startedAt: ago(300), completedAt: ago(110), stepId: "implement_ui", exitCode: 0 }),
    mk({ id: "run-pg-client", taskId: "e83f1b69", taskTitle: "Upgrade the Postgres client to v9", agent: "codex", status: "blocked", startedAt: ago(115), completedAt: ago(70), stepId: "implement", exitCode: 1, blockedReason: "usage limit reached", effort: "high" }),
    mk({ id: "run-pdf-renderer", taskId: "3d7c4a95", taskTitle: "Move invoices to the new PDF renderer", agent: "claude", status: "running", startedAt: ago(30), stepId: "implement", effort: "high" }),
    mk({ id: "run-csv-export", taskId: "b6190e2c", taskTitle: "Add CSV export to the reports table", agent: "claude", status: "running", startedAt: ago(5), stepId: "implement" }),
    mk({ id: "run-quickstart-shots", taskId: "d49a7e03", taskTitle: "Refresh the quickstart screenshots", agent: "claude", status: "running", startedAt: ago(3), stepId: "draft_docs" }),
    mk({ id: "run-readme-typo", taskId: "f02c8b16", taskTitle: "Fix the quickstart command in the README", agent: "codex", status: "completed", startedAt: ago(2880), completedAt: ago(2860), stepId: "fix", exitCode: 0, effort: "low" })
  ];

  return { tasks, runs, inflightTaskIds: ["3d7c4a95", "b6190e2c", "d49a7e03"] };
}
