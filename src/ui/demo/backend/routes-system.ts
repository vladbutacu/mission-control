import type { DemoContext } from "./backend.js";
import { DEMO_KERNEL, DEMO_SKILLS, DEMO_VERSION } from "../fixtures/system.js";
import { DEMO_QUICKSTARTS } from "../fixtures/projects.js";
import { DEMO_WORKFLOWS } from "../fixtures/workflows.js";
import { type DemoRequest, type DemoResponse, bodyOf, fail, notInDemo, ok } from "./routes-shared.js";

const emptyPage = { entries: [] as unknown[], pageSize: 50, nextCursor: null };

function workflowDefinition(id: string): unknown {
  const wf = DEMO_WORKFLOWS.find((w) => w.id === id);
  if (!wf) return null;
  const steps = Object.fromEntries(Object.entries(wf.steps).map(([stepId, step]) => [stepId, { id: stepId, ...step }]));
  return { id: wf.id, name: wf.name, initial: wf.initial, defaults: wf.defaults, steps };
}

/** Everything outside tickets: settings, catalogs, memory, projects and the pages that only read. */
export function handleSystem(ctx: DemoContext, req: DemoRequest): DemoResponse | null {
  const { method, path, query } = req;
  const state = ctx.state;
  let m: RegExpExecArray | null;

  if (path === "/api/connectors/google" && method === "GET") return ok({ configured: false, accounts: [] });
  if (path.startsWith("/api/assistant/settings")) {
    const provider = {
      source: "configured", model: "Preset replies", api: "openai-completions",
      baseUrl: "https://demo.invalid/v1", timeZone: "UTC", credential: false
    };
    const settings = { profiles: [], revision: "demo", current: provider, configured: provider };
    if (method === "GET") return ok(settings);
    const body = bodyOf(req);
    if (path.endsWith("/apply") && body["review"] === "demo") return ok(settings);
    if (body["source"] !== "configured") return fail(400, "Only the preset provider is available in the demo.");
    if (path.endsWith("/test")) return ok({ ok: true });
    if (path.endsWith("/preview")) return ok({ review: "demo", changed: false, next: provider });
    return notInDemo();
  }
  if (path === "/api/plugins/agentkit" && method === "GET") {
    return ok({ mode: "disconnected", installedVersion: null, sharedVersion: null, fingerprint: "demo", affectedWorkflows: [] });
  }
  if (method === "GET" && (path === "/api/connectors/conn-github/issues" || path === "/api/connectors/legacy-pr-plans")) {
    return ok([]);
  }
  if (path === "/api/version") return ok(DEMO_VERSION);
  if (path === "/api/version/check" || path === "/api/update/apply" || path === "/api/shutdown") return notInDemo();

  if (path === "/api/skills" && method === "GET") {
    const q = (query.get("q") ?? "").toLowerCase();
    const skills = DEMO_SKILLS.filter((s) => !q || `${s.name} ${s.description} ${s.content}`.toLowerCase().includes(q));
    return ok({ skills: skills.map(({ name, description, category }) => ({ name, description, category })), kernelSections: Object.keys(DEMO_KERNEL) });
  }
  if ((m = /^\/api\/skills\/([^/]+)$/.exec(path)) && method === "GET") {
    const skill = DEMO_SKILLS.find((s) => s.name === decodeURIComponent(m![1]!));
    return skill ? ok({ name: skill.name, content: skill.content }) : fail(404, "Skill not found.");
  }
  if ((m = /^\/api\/kernel\/([^/]+)$/.exec(path)) && method === "GET") {
    const name = decodeURIComponent(m[1]!);
    return DEMO_KERNEL[name] ? ok({ name, content: DEMO_KERNEL[name] }) : fail(404, "Not found.");
  }

  if (path === "/api/workflows" && method === "GET") return ok(DEMO_WORKFLOWS.map((w) => workflowDefinition(w.id)));
  if ((m = /^\/api\/workflows\/([^/]+)$/.exec(path)) && method === "GET") {
    const def = workflowDefinition(decodeURIComponent(m[1]!));
    return def ? ok(def) : fail(404, "Workflow not found.");
  }

  if (path === "/api/settings" && method !== "GET") {
    const next = { ...state.settings!, ...bodyOf(req) } as NonNullable<typeof state.settings>;
    state.settings = next;
    ctx.emit();
    return ok(next);
  }
  if (path.startsWith("/api/settings/") && method !== "GET") {
    ctx.emit();
    return ok({});
  }

  if (path === "/api/agent-config/detected") return ok([]);
  if (path === "/api/agent-config/probe") {
    const runtimeDiagnostics = Object.fromEntries(
      (state.agentConfig?.tools ?? []).map((t) => [t.id, { available: true, command: t.command, capabilities: {}, diagnostics: [] }])
    );
    return ok({ runtimeDiagnostics });
  }
  if (path === "/api/agent-config/extensions/discover") return ok({ extensions: [] });
  if (path.startsWith("/api/agent-config/") && method === "GET") return ok({});
  if (path.startsWith("/api/agent-config/") && path !== "/api/agent-config/usage/refresh") return notInDemo();
  if (path === "/api/agent-config/usage/refresh") return ok(state.agentUsageSnapshots);

  if (path === "/api/provider-conditions" || path === "/api/provider-conditions/read") {
    return ok({ ...emptyPage, unreadCount: 0, totalCount: 0 });
  }
  if (path === "/api/history") return ok(emptyPage);
  if (path === "/api/runtime-assets" && method === "GET") {
    return ok({ manifest: { schemaVersion: 1, workflows: {}, skills: {}, hashHistory: { workflows: {}, skills: {} } }, migration: { upgraded: { workflows: [], skills: [] }, pendingReview: { workflows: [], skills: [] } }, assets: [] });
  }
  if (path === "/api/targets/complete") return ok([]);
  if (path === "/api/backups/schedule" && method !== "GET") return notInDemo();

  if (path.startsWith("/api/memory/")) return handleMemory(ctx, req);

  if ((m = /^\/api\/projects\/([^/]+)\/(quickstarts|quality-gate|intake\/session)$/.exec(path)) && method === "GET") {
    if (m[2] === "quickstarts") return ok(DEMO_QUICKSTARTS);
    if (m[2] === "quality-gate") {
      return ok({
        status: "ready",
        checks: [
          { name: "Unit tests", category: "test", command: "npm test", required: true },
          { name: "Lint", category: "lint", command: "npm run lint", required: true },
          { name: "Types", category: "typecheck", command: "npm run typecheck", required: false }
        ],
        generatedAt: new Date(ctx.now() - 86_400_000).toISOString(),
        repoPath: state.projects?.find((p) => p.id === m![1])?.repoPath
      });
    }
    return ok({ id: ctx.nextId("intake"), agent: "claude", status: "active", scope: { kind: "project", projectId: m[1] }, messages: [], createdAt: new Date(ctx.now()).toISOString(), updatedAt: new Date(ctx.now()).toISOString() });
  }

  if (path === "/api/attachments" || path.startsWith("/api/terminal/")) return notInDemo();
  return null;
}

function handleMemory(ctx: DemoContext, req: DemoRequest): DemoResponse {
  const { method, path, query } = req;
  const body = bodyOf(req);
  const projectId = method === "POST" ? body["projectId"] : query.get("projectId");
  if (typeof projectId !== "string" || !ctx.state.projects?.some(p => p.id === projectId)) {
    return fail(404, "Project not found.");
  }
  const pages = ctx.state.memoryPages.filter(p => p.projectId === projectId);
  if (path === "/api/memory/pages" && method === "GET") return ok(pages);
  if (path === "/api/memory/pages" && method === "POST") {
    const { slug, type, title, tags, content } = body;
    if (typeof slug !== "string" || !slug || typeof title !== "string" || typeof type !== "string"
      || typeof content !== "string" || !Array.isArray(tags) || !tags.every(tag => typeof tag === "string")) {
      return fail(400, "Invalid note.");
    }
    if (pages.some(p => p.slug === slug)) return fail(409, "Choose another slug. This one is already in use.");
    const note = {
      projectId, id: ctx.nextId("note"), revision: 1, slug, type, title, tags, content,
      updatedAt: new Date(ctx.now()).toISOString()
    };
    ctx.state.memoryPages.unshift(note);
    ctx.emit(["memory"]);
    return ok(note);
  }
  const match = /^\/api\/memory\/pages\/([^/]+)$/.exec(path);
  if (match && (method === "GET" || method === "DELETE")) {
    const slug = decodeURIComponent(match[1]!);
    const page = pages.find(p => p.slug === slug);
    if (!page) return fail(404, "Note not found.");
    if (page.id !== query.get("id") || String(page.revision) !== query.get("revision")) {
      return fail(409, "This note changed. Refresh and try again.");
    }
    if (method === "GET") return ok(page);
    ctx.state.memoryPages = ctx.state.memoryPages.filter(p => p !== page);
    ctx.emit(["memory"]);
    return ok();
  }
  if (path === "/api/memory/index/search" && method === "GET") {
    const q = (query.get("q") ?? "").toLowerCase();
    return ok(pages.filter(p => [p.title, p.slug, p.content, ...p.tags ?? []].join(" ").toLowerCase().includes(q))
      .map(page => ({ ...page, sourceType: "memory", snippet: page.content?.slice(0, 200) })));
  }
  if (path === "/api/memory/index/rebuild" && method === "POST") {
    return ok({ generatedAt: new Date(ctx.now()).toISOString(), documents: pages });
  }
  return notInDemo();
}
