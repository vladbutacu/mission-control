import { listRuns } from "../core/tasks/runs.ts";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { safeRootPath, withFileLock, writeJsonFile } from "../core/infra/fs.ts";
import { projectBindingIdentity } from "../core/projects/binding-identity.ts";
import { getProject, readStoredProjects, type ProjectRecord } from "../core/projects/registry.ts";
import { currentProjectStore, ensureProjectStore, withEngineeringNotes } from "../memory/project-access.ts";
import { withProjectNotes } from "../memory/project-store.ts";
import { readStoredTasks } from "../core/tasks/store.ts";
import { scoreQuery } from "../memory/engine.ts";
import type { OperationalHistoryEvent } from "../core/tasks/history.ts";
import type { Correction, KnowledgeMode } from "../shared/assistant-knowledge.ts";
import { dashboardOrigin } from "./service/viewer-origin.ts";

const file = "data/state/sam-project-knowledge.json";
type Entry = { readGrant?: string; identity: string; store: string; read: boolean; write: boolean };
type Grants = { owner: string; destination: string; generation: string; projects: Record<string, Entry> };
const fields = ["Project notes and their revisions", "Project tickets and descriptions", "Review outcomes and dates"];
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const clean = (s: string) => s.replace(/[\p{Cc}\p{Cf}]/gu, " ").trim().slice(0, 160);
type ProjectExcerpt = {
  project: string; title: string; excerpt: string; fileId: string; version: string; modifiedTime: string; webViewLink: string;
};

export function knowledgeAccess(root: string, destination: string, owner: string,
  shared?: (id: string) => Promise<ProjectExcerpt[]>) {
  function grant(): Grants | null {
    try {
      const row = JSON.parse(readFileSync(safeRootPath(root, file), "utf8")) as Grants;
      return row.owner === owner && row.destination === destination && typeof row.generation === "string" &&
        row.projects && typeof row.projects === "object" ? row : null;
    } catch { return null; }
  }
  async function project(id: string) {
    const p = await getProject(root, id);
    if (!p || p.status !== "active") throw Error("Project unavailable");
    return p;
  }
  function generation() {
    const current = grant();
    if (!current) return "none";
    if (!Object.keys(current.projects).length) return "none";
    try {
      const projects = JSON.parse(readFileSync(safeRootPath(root, "data/state/projects.json"), "utf8")) as ProjectRecord[];
      const identities = Object.entries(current.projects).map(([id, entry]) => {
        const p = projects.find(row => row.id === id && row.status === "active");
        if (!p || entry.identity !== projectBindingIdentity(p)) return [id, "replaced"];
        try {
          const enrollment = readFileSync(safeRootPath(root, "data/project-access/" + id + ".json"), "utf8");
          return [id, entry.identity, hash(enrollment), entry.store];
        } catch { return [id, "missing"]; }
      }).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      return hash([current.generation, identities]);
    } catch { return "unavailable"; }
  }
  async function initialize() {
    await withFileLock(root, file, async () => {
      if (!grant()) await writeJsonFile(root, file, { owner, destination, generation: randomUUID(), projects: {} });
    });
  }
  async function allowed(id: string, mode: KnowledgeMode) {
    const p = await project(id);
    const store = await currentProjectStore(root, id);
    const g = grant(), entry = g?.projects[id];
    if (!g || !entry?.[mode] || entry.identity !== projectBindingIdentity(p) || entry.store !== store?.scope.store) throw Error("Access unavailable");
    return { p, store: store!, generation: g.generation };
  }
  async function settings() {
    const g = grant();
    return { destination, projects: await Promise.all((await readStoredProjects(root)).filter(p => p.status === "active").map(async p => {
      const store = await currentProjectStore(root, p.id);
      const e = g?.projects[p.id];
      const valid = e?.identity === projectBindingIdentity(p) && e.store === store?.scope.store;
      return { ref: p.id, name: clean(p.name), read: !!(valid && e?.read), write: !!(valid && e?.write) };
    })) };
  }
  async function excerptTargets() {
    const current = grant();
    const rows = await settings();
    return rows.projects.flatMap(({ ref, name, read }) => {
      const entry = current?.projects[ref];
      if (!entry || !read) return [];
      return [{ ref, name, binding: hash([ref, entry.identity, entry.store, entry.readGrant]) }];
    });
  }
  async function preview(id: string, mode: KnowledgeMode) {
    if (!["read", "write"].includes(mode)) throw Error("Invalid mode");
    const p = await project(id);
    if (mode === "write") await allowed(id, "read");
    return { ref: id, name: clean(p.name), destination, fields, mode, identity: projectBindingIdentity(p), generation: grant()?.generation ?? "none" };
  }
  async function confirm(v: Awaited<ReturnType<typeof preview>>, valid = () => true) {
    await withFileLock(root, file, async () => {
      const g = grant(), p = await project(v.ref);
      if (!valid() || !g || g.generation !== v.generation || v.destination !== destination ||
          v.identity !== projectBindingIdentity(p) || v.name !== clean(p.name)) throw Error("Preview changed");
      if (v.mode === "write") await allowed(v.ref, "read");
      const store = await ensureProjectStore(root, v.ref);
      if (!valid() || projectBindingIdentity(await project(v.ref)) !== v.identity) throw Error("Project changed");
      const prior = g.projects[v.ref];
      const e = prior?.identity === v.identity && prior.store === store.scope.store ? prior : { identity: v.identity, store: store.scope.store, read: false, write: false };
      const readGrant = v.mode === "read" && !e.read ? { readGrant: randomUUID() } : {};
      await writeJsonFile(root, file, { ...g, generation: randomUUID(),
        projects: { ...g.projects, [v.ref]: { ...e, ...readGrant, [v.mode]: true } } });
    });
  }
  async function revoke(id: string, mode?: KnowledgeMode, valid = () => true) {
    await withFileLock(root, file, async () => {
      const g = grant();
      if (!g || !valid()) throw Error("Access unavailable");
      const projects = { ...g.projects };
      if (!mode || mode === "read") delete projects[id];
      else if (projects[id]) projects[id] = { ...projects[id], write: false };
      await writeJsonFile(root, file, { ...g, generation: randomUUID(), projects });
    });
  }
  async function read(id: string, question: string, dashboard: string) {
    if (!dashboardOrigin(dashboard) || !question.trim() || question.length > 2000) throw Error("Invalid query");
    const a = await allowed(id, "read");
    const url = dashboard + "/#/project/" + encodeURIComponent(id) + "/memory";
    const evidence = await withProjectNotes(a.store, notes => {
      const now = Date.now();
      const current = new Map(notes.list(now).map(row => [row.subject, row]));
      const subjects = [...current.keys()];
      const results: Array<{ source: "note"; id: string; title: string; body: string; revision: number; date: string; url: string; status: "current" | "superseded" }> = [];
      const score = scoreQuery(question);
      for (let revision = notes.revision; revision > 0 && results.length < 36; revision--) {
        for (const id of subjects) {
          const row = notes.read(id, now, revision);
          if (!row || score(row.assertion.title + " " + row.assertion.body, false) <= 0) continue;
          const latest = current.get(row.subject);
          if (!latest) continue;
          if (latest.revision !== row.revision && !results.some(r => r.revision === latest.revision)) {
            results.push({ source: "note", id: latest.subject, title: latest.assertion.title,
              body: latest.assertion.body.slice(0, 6000), revision: latest.revision,
              date: new Date(latest.learnedAt).toISOString(), url, status: "current" });
          }
          results.push({ source: "note", id: row.subject, title: row.assertion.title, body: row.assertion.body.slice(0, 6000),
            revision: row.revision, date: new Date(row.learnedAt).toISOString(),
            url,
            status: latest.revision === row.revision ? "current" : "superseded" });
          if (results.length >= 36) break;
        }
      }
      return results;
    });
    const score = scoreQuery(question);
    const documents = (await shared?.(id) ?? []).filter(row => row.project === id &&
      score(row.title + " " + row.excerpt, false) > 0).map(row => ({
      source: "drive" as const, id: row.fileId, title: row.title, body: row.excerpt, revision: row.version,
      date: row.modifiedTime, url: row.webViewLink, status: "current" as const,
    }));
    const scoped = (await readStoredTasks(root)).filter(t => t.projectId === id && /^[\w-]+$/.test(t.id));
    const tickets = scoped
      .filter(t => score(t.title + " " + t.description, false) > 0).slice(0, 12)
      .map(t => ({ source: "ticket" as const, id: t.id, title: t.title, body: t.description.slice(0, 6000),
        revision: t.updatedAt, date: t.updatedAt, url: dashboard + "/#/task/" + t.id, status: "current" as const }));
    const titles = new Map(scoped.map(t => [t.id, t.title]));
    const verdicts = (await listRuns(root, id)).flatMap(run => {
      const title = titles.get(run.taskId);
      if (run.projectId !== id || !title || !run.review || !run.completedAt) return [];
      const body = run.review.approved ? "Approved" : "Changes requested";
      if (score(title + " " + body, false) <= 0) return [];
      return [{ source: "review" as const, id: run.id, title, body, revision: run.id,
        date: run.completedAt, url: dashboard + "/#/task/" + run.taskId, status: "current" as const }];
    }).slice(0, 12);
    let events: OperationalHistoryEvent[] = [];
    try {
      const data = JSON.parse(await readFile(safeRootPath(root, "data/state/history-events.json"), "utf8")) as { events: OperationalHistoryEvent[] };
      events = data.events;
    } catch { /* No recorded reviews. */ }
    const reviews = events.filter(e => e.projectId === id && /^(plan_approved|plan_changes_requested|step_approved|step_changes_requested|review_completed)$/.test(e.action)
      && /^[\w-]+$/.test(e.taskId) && score(e.summary + " " + e.taskTitle, false) > 0).slice(0, 12)
      .map(e => ({ source: "review" as const, id: e.id, title: e.taskTitle, body: e.summary, revision: e.id,
        date: e.eventTime, url: dashboard + "/#/task/" + e.taskId, status: "current" as const }));
    if ((await allowed(id, "read")).generation !== a.generation) throw Error("Access changed");
    return { evidence: [...documents, ...evidence, ...verdicts, ...reviews, ...tickets].slice(0, 50) };
  }
  async function previewCorrection(c: Correction) {
    const a = await allowed(c.projectId, "write");
    if (!c.body.trim() || c.body.length > 6000 || !c.reason.trim() || c.reason.length > 1000) throw Error("Invalid correction");
    const row = await withProjectNotes(a.store, n => n.read(c.id, Date.now()));
    if (!row || row.revision !== c.revision) throw Error("Note changed");
    return { ref: hash([c, a.generation, a.store.scope]), title: row.assertion.title, previous: row.assertion.body,
      body: c.body, reason: c.reason, correction: c, generation: a.generation };
  }
  async function confirmCorrection(v: Awaited<ReturnType<typeof previewCorrection>>, valid = () => true) {
    const c = v.correction, a = await allowed(c.projectId, "write");
    if (!valid() || v.ref !== hash([c, a.generation, a.store.scope])) throw Error("Access changed");
    await withEngineeringNotes(root, c.projectId, async (n, store) => {
      const row = n.read(c.id, Date.now());
      const current = await allowed(c.projectId, "write");
      if (!valid() || current.generation !== a.generation || store.scope.store !== a.store.scope.store || !row || row.revision !== c.revision) throw Error("Note changed");
      const { appendTo: _append, ...assertion } = row.assertion;
      n.revise({ scope: store.scope, subject: row.subject, requestId: randomUUID(), expectedRevision: n.revision,
        from: Date.now(), until: null, assertion: { ...assertion, body: c.body, provenance: "Operator-approved correction: " + c.reason } }, Date.now());
    });
  }
  async function flag(id: string, source: string, reason: string, valid = () => true) {
    const a = await allowed(id, "read");
    if (!source.trim() || source.length > 200 || !reason.trim() || reason.length > 1000) throw Error("Invalid flag");
    const flags = "data/state/sam-project-flags.json";
    await withFileLock(root, flags, async () => {
      if (!valid() || (await allowed(id, "read")).generation !== a.generation) throw Error("Access changed");
      let rows: unknown[] = [];
      try { rows = JSON.parse(await readFile(safeRootPath(root, flags), "utf8")); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (!Array.isArray(rows)) throw Error("Invalid flags");
      await writeJsonFile(root, flags, [...rows.slice(-199), { owner, destination, project: id, store: a.store.scope.store, source, reason, date: new Date().toISOString() }]);
    });
  }
  return { initialize, generation, settings, excerptTargets, preview, confirm, revoke, read, previewCorrection, confirmCorrection, flag };
}

export function citedProjectAnswer(_answer: string, evidence: Array<{ source: string; id: string; title: string; body: string;
  url: string; date: string; revision: number | string; status?: string }> | undefined) {
  if (!evidence) return _answer;
  if (!evidence.length) return "I couldn’t find an authorized project record for that question.";
  const rows = evidence.slice(0, 12).map(row => {
    if (typeof row.body !== "string" || typeof row.title !== "string" || typeof row.source !== "string" ||
        typeof row.id !== "string" || typeof row.date !== "string") return undefined;
    let parsed: URL;
    try { parsed = new URL(row.url); } catch { return undefined; }
    if (row.source === "drive") {
      if (!/^[a-zA-Z0-9_-]+$/.test(row.id) || parsed.origin !== "https://docs.google.com" ||
          !parsed.pathname.startsWith("/document/d/" + row.id + "/")) return undefined;
      return `- ${row.title}: ${row.body.slice(0, 1200)} [Drive, revision ${row.revision}, ${row.date}](https://docs.google.com/document/d/${row.id}/edit)`;
    }
    if (parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
        !/^#\/(project|task)\/[\w-]+(?:\/memory)?$/.test(parsed.hash)) return undefined;
    const status = row.status === "superseded" ? "Superseded · " : "";
    return `- ${status}${row.title}: ${row.body.slice(0, 1200)} [${row.source} ${row.id}, revision ${row.revision}, ${row.date}](${row.url})`;
  }).filter((row): row is string => !!row);
  return rows.length ? "Retrieved project evidence\n\n" + rows.join("\n") : "I found records, but their destinations could not be verified.";
}
