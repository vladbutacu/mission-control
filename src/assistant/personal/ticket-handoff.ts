import { createHash, randomUUID } from "node:crypto";
import { projectBindingIdentity } from "../../core/projects/binding-identity.ts";
import { readStoredProjects, withProjectRegistryLock, type ProjectRecord } from "../../core/projects/registry.ts";
import { readStoredTasks } from "../../core/tasks/store.ts";
import { createTask } from "../../core/tasks/create.ts";
import { withFileLock } from "../../core/infra/fs.ts";
import { loadAllWorkflows } from "../../core/workflows/cache.ts";
import { dashboardOrigin } from "../service/viewer-origin.ts";
import type { TicketDraft, TicketLink, TicketPreview, TicketSettings } from "../../shared/assistant-tickets.ts";
import type { PersonalState } from "./store.ts";

type Grant = { identity: string };
type Entry = { draft: TicketDraft; identity: string; review: string; taskId: string; state: "preview" | "approved" | "done";
  createdAt: number; retain?: boolean; origin?: string; link?: TicketLink };
export type TicketJournal = { grants: Record<string, Grant>; entries: Record<string, Entry> };
type Store = {
  read(): Promise<PersonalState>;
  update(edit: (data: PersonalState) => void): Promise<PersonalState>;
};

function identity(project: ProjectRecord) {
  return projectBindingIdentity(project);
}
function reviewIdentity(project: ProjectRecord, workflow: unknown) {
  return createHash("sha256").update(JSON.stringify([identity(project), project.name, workflow])).digest("hex");
}
function journal(data: PersonalState): TicketJournal {
  return data.ticketHandoff ??= { grants: {}, entries: {} };
}
function text(value: unknown, max: number): string {
  if (typeof value !== "string" || !value.trim() || value.length > max || /\p{Cc}/u.test(value.replace(/[\n\t]/g, ""))) throw Error("Invalid ticket text.");
  return value.trim();
}
function parseDraft(value: TicketDraft): TicketDraft {
  if (!value || typeof value !== "object" || !Array.isArray(value.criteria) || !value.criteria.length || value.criteria.length > 20)
    throw Error("Provide acceptance criteria.");
  const id = (v: unknown) => {
    if (typeof v !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(v)) throw Error("Invalid identifier.");
    return v;
  };
  return { projectId: id(value.projectId), workflowId: id(value.workflowId), title: text(value.title, 160),
    request: text(value.request, 4000), criteria: value.criteria.map(c => text(c, 500)),
    ...(value.existingId && { existingId: id(value.existingId) }) };
}
function words(value: string) {
  return new Set(value.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
}
function similarity(a: string, b: string) {
  const x = words(a), y = words(b);
  const common = [...x].filter(word => y.has(word)).length;
  return common / Math.max(1, Math.min(x.size, y.size));
}

export function ticketHandoff(root: string, store: Store, dashboard = "http://127.0.0.1:1") {
  if (!dashboardOrigin(dashboard)) throw Error("Invalid dashboard.");
  const lock = <T>(fn: () => Promise<T>) => withFileLock(root, "data/state/sam-ticket-handoff", fn);
  async function project(id: string) {
    const p = (await readStoredProjects(root)).find(row => row.id === id && row.status === "active");
    if (!p) throw Error("Project unavailable.");
    return p;
  }
  async function authorized(id: string) {
    const p = await project(id);
    if ((await store.read()).ticketHandoff?.grants[id]?.identity !== identity(p)) throw Error("Creation access required.");
    return p;
  }
  async function workflows() {
    const all = await loadAllWorkflows(root);
    const superseded = new Set([...all.values()].flatMap(w => w.supersedes ? [w.supersedes] : []));
    return [...all.values()].filter(w => !superseded.has(w.id));
  }
  async function settings(): Promise<TicketSettings> {
    const grants = (await store.read()).ticketHandoff?.grants ?? {};
    return { projects: (await readStoredProjects(root)).filter(p => p.status === "active")
      .map(p => ({ id: p.id, name: p.name, granted: grants[p.id]?.identity === identity(p) })),
      workflows: (await workflows()).map(w => ({ id: w.id, name: w.name })) };
  }
  async function previewGrant(id: string) {
    const p = await project(id);
    return { id: p.id, name: p.name, identity: identity(p) };
  }
  async function grant(preview: Awaited<ReturnType<typeof previewGrant>>, valid: () => boolean) {
    await lock(() => withProjectRegistryLock(root, async () => {
      const p = await project(preview.id);
      if (!valid() || identity(p) !== preview.identity || p.name !== preview.name) throw Error("Project changed.");
      await store.update(data => { journal(data).grants[p.id] = { identity: identity(p) }; });
    }));
  }
  async function revoke(id: string, valid: () => boolean) {
    await lock(async () => {
      if (!valid()) throw Error("Session changed.");
      await store.update(data => { delete journal(data).grants[id]; });
    });
  }
  async function matches(draft: TicketDraft) {
    const tasks = await readStoredTasks(root);
    return tasks.filter(t => t.projectId === draft.projectId && !t.resolution)
      .map(t => ({ id: t.id, name: t.title, score: similarity(draft.title, t.title) }))
      .filter(t => t.score >= 0.6).sort((a,b) => b.score - a.score).slice(0, 5)
      .map(({ id, name }) => ({ id, name }));
  }
  async function validate(draft: TicketDraft) {
    const p = await authorized(draft.projectId);
    if (!(await workflows()).some(w => w.id === draft.workflowId)) throw Error("Workflow unavailable.");
    if (draft.existingId && !(await readStoredTasks(root)).some(t =>
      t.id === draft.existingId && t.projectId === p.id && !t.resolution)) throw Error("Ticket unavailable.");
    return p;
  }
  async function preview(input: TicketDraft): Promise<TicketPreview> {
    const draft = parseDraft(input);
    return lock(() => withProjectRegistryLock(root, async () => {
      const p = await validate(draft);
      const workflow = (await workflows()).find(w => w.id === draft.workflowId)!;
      const candidates = await matches(draft);
      const ref = randomUUID();
      await store.update(data => {
        const j = journal(data);
        // Keep approved intents for recovery. Expire unused previews.
        for (const [key, entry] of Object.entries(j.entries)) {
          if (entry.state === "preview" && Date.now() - entry.createdAt > 30 * 60_000) delete j.entries[key];
        }
        j.entries[ref] = { draft, identity: identity(p), review: reviewIdentity(p, workflow), taskId: randomUUID(), state: "preview", createdAt: Date.now() };
      });
      return { ref, draft, project: p.name, workflow: workflow.name, matches: candidates };
    }));
  }
  async function confirm(ref: string, consent: { retain: boolean; origin?: string }, valid: () => boolean): Promise<TicketLink> {
    if (!/^[a-f0-9-]{36}$/.test(ref)) throw Error("Invalid review.");
    return lock(() => withProjectRegistryLock(root, async () => {
      const entry = (await store.read()).ticketHandoff?.entries[ref];
      if (!entry || !valid()) throw Error("Review unavailable.");
      // Only a reserved creation ID proves intake already committed before a crash.
      if (!entry.draft.existingId && entry.state === "done" && entry.link) return entry.link;
      const saved = !entry.draft.existingId && entry.state === "approved" && (await readStoredTasks(root))
        .find(t => t.id === entry.taskId && t.projectId === entry.draft.projectId);
      if (saved) {
        const link = { id: saved.id, title: saved.title, url: dashboard + "/#/task/" + encodeURIComponent(saved.id) };
        await store.update(data => { const row = journal(data).entries[ref]!; row.state = "done"; row.link = link; });
        return link;
      }
      const p = await validate(entry.draft);
      const workflow = (await workflows()).find(w => w.id === entry.draft.workflowId);
      if (identity(p) !== entry.identity || reviewIdentity(p, workflow) !== entry.review) throw Error("Project or workflow changed.");
      if (entry.state === "done" && entry.link) return entry.link;
      if (entry.state === "preview" && Date.now() - entry.createdAt > 30 * 60_000) throw Error("Review expired.");
      if (entry.state === "preview") {
        await store.update(data => {
          if (!valid()) throw Error("Session changed.");
          const row = journal(data).entries[ref]!;
          row.state = "approved";
          row.retain = consent.retain;
          if (consent.retain && consent.origin) row.origin = consent.origin;
        });
      }
      if (!valid()) throw Error("Session changed.");
      const draft = entry.draft;
      const id = draft.existingId ?? (await createTask(root, {
        title: draft.title,
        description: draft.request + "\n\nAcceptance criteria\n" + draft.criteria.map(c => "- " + c).join("\n"),
        workflowId: draft.workflowId, projectId: p.id, repoPath: p.repoPath, source: "manual",
        targets: [{ raw: "@" + p.repoPath, path: p.repoPath, kind: "directory" }],
      }, { exactWorkflow: true, reservedId: entry.taskId, skipCapture: true })).id;
      const task = (await readStoredTasks(root)).find(t => t.id === id && t.projectId === p.id);
      if (!task) throw Error("Ticket unavailable.");
      const link = { id, title: task.title, url: dashboard + "/#/task/" + encodeURIComponent(id) };
      await store.update(data => {
        const row = journal(data).entries[ref]!;
        row.state = "done";
        row.link = link;
      });
      return link;
    }));
  }
  async function links() {
    return Object.values((await store.read()).ticketHandoff?.entries ?? {})
      .filter(e => e.state === "done" && e.link).map(e => e.link!);
  }
  async function originLinks(origin: string) {
    return Object.values((await store.read()).ticketHandoff?.entries ?? {})
      .filter(e => e.retain && e.origin === origin && e.state === "done" && e.link).map(e => e.link!);
  }
  async function recoveries() {
    return Object.entries((await store.read()).ticketHandoff?.entries ?? {})
      .filter(([, entry]) => entry.state === "approved")
      .map(([ref, entry]) => ({ ref, draft: entry.draft }));
  }
  return { settings, previewGrant, grant, revoke, preview, confirm, links, recoveries, originLinks };
}
