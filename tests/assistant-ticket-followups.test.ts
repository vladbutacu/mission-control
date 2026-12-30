import { expect, it } from "vitest";
import { draftTicketFollowup } from "../src/assistant/personal/ticket-followups.ts";

const evidence = [
  { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z", checkedAt: "2026-01-01T00:00:20Z",
    delivery: { environment: "staging", state: "deployed" as const, id: 1, revision: "merge-1", deployedAt: "2026-01-01T00:00:20Z", url: "https://example.test/deploy/1" } },
  { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z", checkedAt: "2026-01-01T00:00:21Z",
    delivery: { environment: "staging", state: "deployed" as const, id: 1, revision: "merge-1", deployedAt: "2026-01-01T00:00:20Z", url: "https://example.test/deploy/1" } },
  { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z", checkedAt: "2026-01-01T00:00:30Z",
    delivery: { environment: "production", state: "validated" as const, id: 2, revision: "merge-1", check: "release:production:2",
      deployedAt: "2026-01-01T00:00:25Z", validatedAt: "2026-01-01T00:00:30Z", url: "https://example.test/deploy/2" } },
] as const;

it("deduplicates delivery evidence and qualifies updates when the requested milestone is missing", () => {
  const stage = draftTicketFollowup({ taskId: "ticket-1", environment: "staging", milestone: "deployed", evidence });
  expect(stage.supportingEvents).toHaveLength(2);
  expect(stage.body).toContain("deployed to staging");
  const production = draftTicketFollowup({ taskId: "ticket-1", environment: "production", milestone: "validated", evidence, configuredCheck: "release" });
  expect(production.body).toContain("passed its configured validation check");
  const unverified = draftTicketFollowup({ taskId: "ticket-1", environment: "production", milestone: "validated", evidence: [
    { ...evidence[2], delivery: { ...evidence[2].delivery, state: "failed" } },
  ] });
  expect(unverified.body).not.toContain("validated in production");
  expect(unverified.body).toContain("I don't have confirmed production validation");
});

it("invalidates a draft after rollback, a newer customer message, or a destination change", () => {
  const base = { taskId: "ticket-1", environment: "production", milestone: "validated" as const,
    evidence, customerRevision: 1 };
  const draft = draftTicketFollowup(base);
  expect(draftTicketFollowup({ ...base, environment: "staging" }).fingerprint).not.toBe(draft.fingerprint);
  expect(draftTicketFollowup({ ...base, customerRevision: 2 }).fingerprint).not.toBe(draft.fingerprint);
  const rolledBack = draftTicketFollowup({ ...base, configuredCheck: "release", evidence: [...evidence,
    { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z", checkedAt: "2026-01-01T00:00:40Z",
      delivery: { environment: "production", state: "replaced", id: 2, replacementId: 3, revision: "merge-1", url: "https://example.test/deploy/2" } }] });
  expect(rolledBack.body).toContain("deployment has been replaced");
  expect(rolledBack.body).not.toContain("validated in production");
  expect(rolledBack.supportingEvents).toContain("Replaced by deployment 3");
});

it("does not claim validation from a deployment for an older merged revision", () => {
  const updated = [{ head: "head-2", merged: "merge-2", mergedAt: "2026-01-02T00:00:00Z", checkedAt: "2026-01-02T00:00:10Z",
    delivery: { environment: "production", state: "validated" as const, id: 2, revision: "merge-1",
      deployedAt: "2026-01-01T00:00:25Z", validatedAt: "2026-01-01T00:00:30Z", url: "https://example.test/deploy/2" } }];
  const draft = draftTicketFollowup({ taskId: "ticket-1", environment: "production", milestone: "validated", evidence: updated });
  expect(draft.qualified).toBe(true);
  expect(draft.body).not.toContain("passed its configured validation check");
});

it("keeps validation tied to the configured check and treats validated delivery as deployed", () => {
  const row = { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z", checkedAt: "2026-01-01T00:00:30Z",
    delivery: { environment: "production", state: "validated" as const, id: 2, revision: "merge-1", check: "release:production:2",
      deployedAt: "2026-01-01T00:00:20Z", validatedAt: "2026-01-01T00:00:30Z", url: "https://example.test/deploy/2" } };
  const deployed = draftTicketFollowup({ taskId: "ticket-1", environment: "production", milestone: "deployed",
    configuredCheck: "release", evidence: [row] });
  expect(deployed.qualified).toBe(false);
  expect(deployed.body).toContain("deployed to production");
  expect(deployed.supportingEvents).toContain("deployed merge-1 at 2026-01-01T00:00:20Z");
  const changedCheck = draftTicketFollowup({ taskId: "ticket-1", environment: "production", milestone: "validated",
    configuredCheck: "other", evidence: [row] });
  expect(changedCheck.qualified).toBe(true);
  expect(changedCheck.body).not.toContain("passed its configured validation check");
  expect(changedCheck.fingerprint).not.toBe(draftTicketFollowup({ taskId: "ticket-1", environment: "production",
    milestone: "validated", configuredCheck: "release", evidence: [row] }).fingerprint);
});

it("keeps the newest status when a deployment is observed repeatedly", () => {
  const common = { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z" };
  const rows = [
    { ...common, checkedAt: "2026-01-01T00:00:40Z", delivery: { environment: "production", state: "replaced" as const,
      id: 1, replacementId: 2, revision: "merge-1", url: "https://example.test/1" } },
    { ...common, checkedAt: "2026-01-01T00:00:30Z", delivery: { environment: "production", state: "validated" as const,
      id: 1, revision: "merge-1", check: "release:production:1", deployedAt: "2026-01-01T00:00:20Z",
      validatedAt: "2026-01-01T00:00:30Z", url: "https://example.test/1" } },
    { ...common, checkedAt: "2026-01-01T00:00:20Z", delivery: { environment: "production", state: "replaced" as const,
      id: 1, replacementId: 2, revision: "merge-1", url: "https://example.test/1" } },
  ];
  const draft = draftTicketFollowup({ taskId: "ticket-1", environment: "production", milestone: "validated",
    configuredCheck: "release", evidence: rows });
  expect(draft.body).toContain("deployment has been replaced");
  expect(draft.body).not.toContain("passed its configured validation check");
});

it("offers a qualified merge update when no delivery environment is configured or observed", () => {
  const draft = draftTicketFollowup({ taskId: "ticket-1", environment: "unverified", milestone: "merged", evidence: [
    { head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:10Z", checkedAt: "2026-01-01T00:00:20Z" },
  ] });
  expect(draft.qualified).toBe(false);
  expect(draft.body).toContain("The change has merged");
  expect(draft.body).not.toMatch(/live|available in production|validated/iu);
});
