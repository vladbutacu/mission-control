import { googleActions } from "../src/assistant/personal/google-actions.ts";
import { ticketFollowupReply } from "../src/assistant/personal/ticket-followup-reply.ts";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { onboardProject, updateProject } from "../src/core/projects/registry.ts";
import { readStoredTasks } from "../src/core/tasks/store.ts";
import { updateTask } from "../src/core/tasks/store.ts";
import { refreshEvidence, type RevisionEvidence } from "../src/core/merge-request/evidence-history.ts";
import { ticketHandoff } from "../src/assistant/personal/ticket-handoff.ts";
import type { PersonalState } from "../src/assistant/personal/store.ts";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "sam-ticket-"));
  await ensureHarnessRepository(root);
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

it("requires a separate creation grant and creates one private, unapproved ticket on concurrent retries", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  let state: PersonalState = { feeds: [] };
  const store = {
    read: async () => structuredClone(state),
    update: async (edit: (data: PersonalState) => void) => { edit(state); return structuredClone(state); },
  };
  const service = ticketHandoff(root, store);
  const draft = { projectId: project.id, workflowId: "code-feature-v3", title: "Repair export",
    request: "Fix export", criteria: ["Export works"] };
  await expect(service.preview(draft)).rejects.toThrow();
  const grant = await service.previewGrant(project.id);
  await service.grant(grant, () => true);
  const preview = await service.preview(draft);
  expect(await readStoredTasks(root)).toHaveLength(0);
  const results = await Promise.all([service.confirm(preview.ref, { retain: true, origin: "private-chat" }, () => true),
    service.confirm(preview.ref, { retain: true, origin: "private-chat" }, () => true)]);
  expect(results[0]?.id).toBe(results[1]?.id);
  const tasks = await readStoredTasks(root);
  expect(tasks).toHaveLength(1);
  expect(JSON.stringify(tasks)).not.toContain("private-chat");
  expect(tasks[0]).toMatchObject({ title: "Repair export", projectId: project.id, source: "manual" });
  expect(tasks[0]?.approvedAt).toBeUndefined();
  expect(await service.links()).toHaveLength(1);
  await service.unlink(preview.ref, () => true);
  expect(await service.originLinks("private-chat")).toEqual([]);
  expect(await readStoredTasks(root)).toHaveLength(1);
  await updateProject(root, project.id, { status: "paused" });
  expect(await service.confirm(preview.ref, { retain: false }, () => true)).toEqual(results[0]);
  await expect(service.preview(draft)).rejects.toThrow();
});

it("keeps omitted mail context private and recovers existing links after access changes", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  const mail = { subject: "Export", body: "Repair export", headers: "private-header", other: "private-message" };
  let state: PersonalState = { feeds: [] };
  const store = { read: async () => structuredClone(state),
    update: async (edit: (data: PersonalState) => void) => { edit(state); return structuredClone(state); } };
  const service = ticketHandoff(root, store);
  await service.grant(await service.previewGrant(project.id), () => true);
  const draft = { projectId: project.id, workflowId: "code-feature-v3", title: mail.subject,
    request: mail.body, criteria: ["Export works"] };
  const first = await service.preview(draft);
  const created = await service.confirm(first.ref, { retain: false, origin: "inbox:private" }, () => true);
  expect(await service.originLinks("inbox:private")).toEqual([]);
  const existing = await service.preview({ ...draft, existingId: created.id });
  const linked = await service.confirm(existing.ref, { retain: true, origin: "inbox:private" }, () => true);
  expect(linked.id).toBe(created.id);
  expect(await service.originLinks("inbox:private")).toEqual([linked]);
  expect(await service.originLinks("inbox:other")).toEqual([]);
  const tasks = await readStoredTasks(root);
  expect(tasks).toHaveLength(1);
  expect(JSON.stringify(tasks)).not.toMatch(/private-header|private-message|inbox:private/);
  const entry = state.ticketHandoff!.entries[first.ref]!;
  entry.state = "approved";
  delete entry.link;
  await service.revoke(project.id, () => true);
  const retry = () => ticketHandoff(root, store).confirm(existing.ref, { retain: true }, () => true);
  await expect(retry()).rejects.toThrow("Creation access required");
  const pending = state.ticketHandoff!.entries[existing.ref]!;
  pending.state = "approved";
  delete pending.link;
  await expect(retry()).rejects.toThrow("Creation access required");
  expect(await service.originLinks("inbox:private")).toEqual([]);
  await service.grant(await service.previewGrant(project.id), () => true);
  await updateProject(root, project.id, { status: "paused" });
  await expect(retry()).rejects.toThrow("Project unavailable");
  expect(await ticketHandoff(root, store).confirm(first.ref, { retain: false }, () => true)).toEqual(created);
  expect(await readStoredTasks(root)).toHaveLength(1);
});

it("keeps follow-up private and invalidates a reviewed suggestion when deployment evidence changes", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  await updateProject(root, project.id, { delivery: { environment: "production", check: "release" } });
  const state: PersonalState = { feeds: [], advice: [{ key: "key", id: "original", thread: "thread", access: ["read"], evidence: [],
    item: { ref: "private", title: "Export", detail: "Customer report", at: 1, source: { provider: "Gmail", account: "me@example.test" } } }] };
  const store = { read: async () => structuredClone(state),
    update: async (edit: (data: PersonalState) => void) => { edit(state); return structuredClone(state); } };
  const service = ticketHandoff(root, store);
  await service.grant(await service.previewGrant(project.id), () => true);
  const report = { projectId: project.id, workflowId: "code-feature-v3", title: "Repair export",
    request: "Fix export", criteria: ["Export works"] };
  const existing = await service.confirm((await service.preview(report)).ref, { retain: false }, () => true);
  const preview = await service.preview({ ...report, existingId: existing.id });
  const link = await service.confirm(preview.ref, { retain: true, origin: "inbox:private" }, () => true);
  expect(link.id).toBe(existing.id);
  expect(JSON.stringify(await readStoredTasks(root))).not.toContain("me@example.test");
  const task = (await readStoredTasks(root)).find(row => row.id === link.id)!;
  const url = "https://github.com/acme/portal/pull/12";
  await updateTask(root, task.id, row => ({ ...row, mergeRequest: { provider: "github", url, number: 12,
    state: "merged", mergedAt: "2026-01-01T00:00:00.000Z" } }));
  const evidence = (delivery: RevisionEvidence["delivery"]): RevisionEvidence => ({ repository: "github.com/acme/portal", url,
    head: "head-1", merged: "merge-1", mergedAt: "2026-01-01T00:00:00.000Z", checkedAt: "2026-01-01T00:01:00.000Z",
    target: "main", local: "passed", automated: "passed", human: "passed",
    trusted: null as unknown as RevisionEvidence["trusted"], ci: { state: "passed", failures: [] }, ...(delivery && { delivery }) });
  await refreshEvidence(root, task.id, url, "merge-1", async () => evidence(undefined));
  expect((await service.followup(preview.ref, "production", "validated", () => true)).qualified).toBe(true);
  await refreshEvidence(root, task.id, url, "merge-1", async () => evidence({ environment: "staging", state: "deployed",
    id: 1, revision: "merge-1", deployedAt: "2026-01-01T00:01:00Z", url: "https://github.com/acme/portal/deployments/1" }));
  const options = await service.followupOptions(preview.ref);
  expect(options.environments).toEqual(["production", "staging", "unverified"]);
  const staging = await service.followup(preview.ref, "staging", "deployed", () => true);
  expect(staging.body).toContain("deployed to staging");
  await refreshEvidence(root, task.id, url, "merge-1", async () => evidence({ environment: "production", state: "validated",
    id: 2, revision: "merge-1", check: "release:production:2", deployedAt: "2026-01-01T00:01:00Z",
    validatedAt: "2026-01-01T00:02:00Z", url: "https://github.com/acme/portal/deployments/2" }));
  expect((await service.followupOptions(preview.ref)).environments).toEqual(["production", "staging", "unverified"]);
  const draft = await service.followup(preview.ref, "production", "validated", () => true);
  expect(draft.body).toContain("passed its configured validation check");
  expect(await service.validateFollowup(preview.ref, "production", "validated", draft.fingerprint)).toBe(true);
  await verifyReviewedReply(state, await service.replyOrigin(preview.ref), draft.body,
    () => service.validateFollowup(preview.ref, "production", "validated", draft.fingerprint));
  await updateProject(root, project.id, { delivery: { environment: "production", check: "new-release-check" } });
  expect(await service.validateFollowup(preview.ref, "production", "validated", draft.fingerprint)).toBe(false);
  await updateProject(root, project.id, { delivery: { environment: "production", check: "release" } });
  await refreshEvidence(root, task.id, url, "merge-1", async () => evidence({ environment: "production", state: "replaced",
    id: 2, replacementId: 3, revision: "merge-1", url: "https://github.com/acme/portal/deployments/2" }));
  expect(await service.validateFollowup(preview.ref, "production", "validated", draft.fingerprint)).toBe(false);
  const stale = JSON.stringify(await service.followupOptions(preview.ref));
  expect(stale).not.toContain("example.test");
  await service.unlink(preview.ref, () => true);
  expect(await readStoredTasks(root)).toHaveLength(1);
  expect(await service.originLinks("inbox:private")).toEqual([]);
});

it("invalidates a preview when the displayed project name changes", async () => {
  const repoPath = join(root, "repo");
  await mkdir(repoPath);
  execFileSync("git", ["init", "-q"], { cwd: repoPath });
  const project = await onboardProject(root, { name: "Portal", repoPath });
  const state: PersonalState = { feeds: [] };
  const service = ticketHandoff(root, { read: async () => state,
    update: async edit => { edit(state); return state; } });
  await service.grant(await service.previewGrant(project.id), () => true);
  const preview = await service.preview({ projectId: project.id, workflowId: "code-feature-v3",
    title: "Repair", request: "Fix export", criteria: ["Works"] });
  await updateProject(root, project.id, { name: "Renamed" });
  await expect(service.confirm(preview.ref, { retain: false }, () => true)).rejects.toThrow();
  expect(await readStoredTasks(root)).toHaveLength(0);
});

async function verifyReviewedReply(state: PersonalState, origin: string, body: string, guard: () => Promise<boolean>) {
  const thread = { id: "thread", messages: [{ id: "original", threadId: "thread", payload: { headers: [
    { name: "From", value: "customer@example.test" }, { name: "Subject", value: "Export" },
    { name: "Message-ID", value: "<report@example.test>" }
  ] } }] };
  const source = { providerId: "gmail", grant: "read", subject: "id", email: "me@example.test",
    calendars: [], reads: { thread: async () => thread } };
  let intent = "";
  const request = vi.fn(async (_url: string, init?: RequestInit) => {
    if (init?.method === "POST") {
      const raw = Buffer.from(JSON.parse(String(init.body)).raw, "base64url").toString();
      intent = raw.match(/X-MC-Intent: ([a-f0-9]+)/u)![1]!;
      return { id: "sent", threadId: thread.id };
    }
    return { id: "sent", threadId: thread.id, labelIds: ["SENT"], payload: { mimeType: "text/plain", headers: [
      { name: "From", value: source.email }, { name: "To", value: "customer@example.test" },
      { name: "In-Reply-To", value: "<report@example.test>" }, { name: "Subject", value: "Re: Export" },
      { name: "X-MC-Intent", value: intent }
    ], body: { data: Buffer.from(body).toString("base64url") } } };
  });
  const google = { sources: async () => [source], replyAccess: async () => ({ id: "send", request }) };
  const actions = googleActions(undefined, google as never);
  const present = vi.fn();
  const prepare = ticketFollowupReply({ state: { read: async () => state } as never, google: google as never,
    actions, decisions: { present } as never, notify: () => {} });
  expect(await prepare({ sample: { id: "conversation", revision: 1, context: "context" } } as never,
    origin, body, () => true, guard)).toBe(true);
  expect(request).not.toHaveBeenCalled();
  const [, proposal, validate] = present.mock.lastCall!;
  expect(proposal.change).toMatchObject({ to: "customer@example.test", body, reply: { message: "original" } });
  expect(await validate()).toBe(true);
  const receipts: string[] = [];
  await actions.execute(proposal, () => true, async receipt => { receipts.push(receipt.state); return true; });
  expect(receipts).toEqual(["unverified", "verified"]);
  expect(request.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
}
