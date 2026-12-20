import type { AutonomyJob, MemoryPage, ProjectSummary, QuickstartsFile } from "@ui/app/types.js";

/** Three made-up projects. Paths are invented and point nowhere. */
export function demoProjects(now: number): ProjectSummary[] {
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
  return [
    { id: "proj-northwind", name: "northwind-api", repoPath: "/work/northwind-api", status: "active", createdAt: at(40), updatedAt: at(0), lastSeenAt: at(0) },
    { id: "proj-lumen", name: "lumen-web", repoPath: "/work/lumen-web", status: "active", createdAt: at(31), updatedAt: at(0), lastSeenAt: at(0) },
    { id: "proj-atlas", name: "atlas-docs", repoPath: "/work/atlas-docs", status: "active", createdAt: at(12), updatedAt: at(1), lastSeenAt: at(1) }
  ];
}

export function demoMemory(now: number): MemoryPage[] {
  const at = (days: number) => new Date(now - days * 86_400_000).toISOString();
  return [
    { id: "n1", revision: 1, projectId: "proj-northwind", slug: "overview", type: "project", title: "Project overview", tags: ["auto"], updatedAt: at(9), content: "# northwind-api\n\nA REST API for orders, invoices and customers. TypeScript on Node, Postgres, deployed as one container.\n\n- Tests: `npm test` (Vitest)\n- Lint: `npm run lint`\n- Money is stored as integer cents.\n" },
    { id: "n2", revision: 1, projectId: "proj-northwind", slug: "payments-conventions", type: "decision", title: "Payments conventions", tags: ["payments"], updatedAt: at(5), content: "Every charge carries an idempotency key. Retried requests must reuse it.\n" },
    { id: "n3", revision: 1, projectId: "proj-lumen", slug: "overview", type: "project", title: "Project overview", tags: ["auto"], updatedAt: at(14), content: "# lumen-web\n\nThe storefront. Preact and Vite. Design tokens live in `src/styles/tokens.css`.\n" },
    { id: "n4", revision: 1, projectId: "proj-atlas", slug: "overview", type: "project", title: "Project overview", tags: ["auto"], updatedAt: at(3), content: "# atlas-docs\n\nUser documentation. Markdown pages, one folder per product area.\n" }
  ];
}

export function demoJobs(now: number): AutonomyJob[] {
  return [
    { id: "worktree-cleanup-sweep", title: "Worktree cleanup sweep", description: "Remove isolated git worktrees after their tickets finish.", schedule: "every-1h", status: "active", runMode: "automatic", approvalPolicy: "read-only", isRunning: false, scope: "harness", lastRunAt: new Date(now - 25 * 60_000).toISOString(), lastSummary: "Removed 2 finished worktrees." },
    { id: "docs-gardening", title: "Docs gardening", description: "Look for pages that no longer match the code.", schedule: "every-24h", status: "paused", runMode: "manual", approvalPolicy: "read-only", isRunning: false, scope: "project", scopeId: "proj-atlas", scopeLabel: "atlas-docs" }
  ];
}

export const DEMO_QUICKSTARTS: QuickstartsFile = {
  status: "ready",
  quickstarts: [
    { label: "Find slow tests", prompt: "Find the five slowest tests and suggest how to speed them up." },
    { label: "Explain the layout", prompt: "Explain how this repository is laid out." },
    { label: "Fix a flaky test", prompt: "Find a flaky test and fix its cause." }
  ]
};
