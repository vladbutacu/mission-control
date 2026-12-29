import { validateBudgetPolicy } from "../../core/tasks/execution-budget.ts";
import { decideIssueAssignment } from "../../connectors/issue-assignment.ts";
import { decideAssignment } from "../../connectors/source-assignment.ts";
import { orderBacklog } from "../../connectors/issue-readiness.ts";
import { projectBacklogSnapshot } from "../../connectors/project-backlog.ts";
import { manualRequest } from "../../autonomy/job-claims.ts";
import { gitSignoffEnabled } from "../../core/infra/git.ts";
import { Router } from "express";

import {
  getProject,
  readStoredProjects,
  listProjects,
  onboardProject,
  updateProject,
  removeProject,
  type OnboardProjectInput,
  type UpdateProjectInput
} from "../../core/projects/registry.ts";
import {
  setProjectJobRunMode,
  runProjectJob
} from "../../core/projects/scoped-autonomy.ts";
import {
  generateProjectQuickstarts,
  readProjectQuickstarts,
  startProjectQuickstarts
} from "../../core/projects/quickstarts.ts";
import {
  readProjectQualityGate,
  validateGateChecks,
  writeProjectQualityGateRun,
  writeQualityGate,
  type QualityGateCheck,
  type QualityGateFile
} from "../../core/projects/quality-gate.ts";
import {
  generateProjectQualityGate,
  startProjectQualityGate
} from "../../core/projects/quality-gate-generation.ts";
import { pickFolder } from "../../core/projects/folder-picker.ts";
import { runProjectGateChecks } from "../../core/projects/project-checks.ts";
import {
  addIntakeMessage,
  confirmIntakeDraft,
  dismissIntakeDraft,
  getIntakeSession,
  resetIntakeSession,
  retryIntakeQueueItem,
  startIntakeQueue
} from "../../core/intake/intake.ts";
import { asyncRoute, asStringArray, param, turnOptions, type ServerOptions } from "./helpers.ts";
import type { AutonomyRunMode } from "../../autonomy/job-types.ts";
import type { IntakeScope } from "../../core/types.ts";
import { parseReviewPreference } from "../../core/workflows/review-policy.ts";

function projectScope(projectId: string): IntakeScope {
  return { kind: "project", projectId };
}

async function requireProject(root: string, projectId: string): Promise<void> {
  const project = await getProject(root, projectId);
  if (!project) throw new Error(`Project not found: ${projectId}`);
}

export function createProjectsRouter(options: ServerOptions): Router {
  const router = Router();
  let picked: { path: string; expiresAt: number } | undefined;

  router.get("/projects/backlog/counts", asyncRoute(async (_req, res) => {
    const { rows, connections, groups } = await projectBacklogSnapshot(options.root);
    const projects: Record<string, number> = {};
    const targets = new Map<string, Map<string, string>>();
    let unassigned = 0;
    for (const row of rows) {
      if (!row.projectId) {
        unassigned++;
        continue;
      }
      projects[row.projectId] = (projects[row.projectId] ?? 0) + 1;
      const names = targets.get(row.connectionId) ?? new Map<string, string>();
      names.set(row.projectId, row.projectName ?? row.projectId);
      targets.set(row.connectionId, names);
    }
    const destinations = connections.map(({ id, checkedAt, coverage }) => ({
      id, checkedAt, partial: coverage?.complete === false,
      projects: Array.from(targets.get(id) ?? [], ([id, name]) => ({ id, name }))
    }));
    res.json({ projects, unassigned, groups, destinations, partial: connections.some(c => c.coverage?.complete === false) });
  }));

  router.get("/projects/backlog/linked/:id", asyncRoute(async (req, res) => {
    const id = param(req.params["id"], "id");
    const { rows } = await projectBacklogSnapshot(options.root);
    const match = rows.find(row => row.taskId === id);
    if (!match) return res.json(null);
    const { placement: _placement, ...row } = match;
    return res.json({ ...row, readiness: row.stale ? "unverified" : row.readiness });
  }));

  router.post("/projects/backlog/issue-assignment", asyncRoute(async (req, res) => {
    res.json(await decideIssueAssignment(options.root, req.body));
  }));

  router.post("/projects/backlog/assignment", asyncRoute(async (req, res) => {
    res.json(await decideAssignment(options.root, req.body, picked));
  }));

  router.get("/projects/:projectId/backlog", asyncRoute(async (req, res) => {
    const id = param(req.params["projectId"], "projectId");
    if (id !== "~unassigned" && !(await readStoredProjects(options.root)).some(project => project.id === id)) {
      throw new Error(`Project not found: ${id}`);
    }
    const snapshot = await projectBacklogSnapshot(options.root);
    const rows = snapshot.rows.filter(row => (row.projectId ?? "~unassigned") === id);
    const source = typeof req.query["source"] === "string" ? req.query["source"] : "";
    const label = typeof req.query["label"] === "string" ? req.query["label"] : "";
    const search = typeof req.query["search"] === "string" ? req.query["search"].toLowerCase().trim() : "";
    const readiness = typeof req.query["readiness"] === "string" ? req.query["readiness"] : "";
    const scoped = rows.filter(row => !source || row.source === source);
    const counts = { ready: 0, blocked: 0, unverified: 0 };
    for (const row of scoped) counts[row.stale ? "unverified" : row.readiness]++;
    const filtered = orderBacklog(scoped.filter(row =>
      (!readiness || (row.stale ? "unverified" : row.readiness) === readiness) &&
      (!label || row.labels.includes(label)) &&
      (!search || [row.number, row.title, ...row.labels].some(value => value.toLowerCase().includes(search)))));
    const rawPage = Number(req.query["page"] ?? 1);
    const size = 50;
    const requestedPage = Number.isSafeInteger(rawPage) && rawPage > 0 ? rawPage : 1;
    const page = Math.min(requestedPage, Math.max(1, Math.ceil(filtered.length / size)));
    const connections = snapshot.connections;
    res.json({ items: filtered.slice((page - 1) * size, page * size).map(({ placement: _placement, ...row }) => ({ ...row,
      readiness: row.stale ? "unverified" : row.readiness })), counts, total: filtered.length,
      count: scoped.length, labels: [...new Set(rows.flatMap(row => row.labels))].sort(), page, size, connections });
  }));

  router.get(
    "/projects",
    asyncRoute(async (_req, res) => {
      res.json(await listProjects(options.root));
    })
  );

  router.post(
    "/projects/pick-folder",
    asyncRoute(async (_req, res) => {
      const result = await pickFolder();
      if ("unavailable" in result) {
        res.status(501).json({ error: "No native folder picker is available on this platform." });
        return;
      }
      if ("canceled" in result) {
        res.json({ canceled: true });
        return;
      }
      picked = { path: result.path, expiresAt: Date.now() + 10 * 60_000 };
      res.json({ path: result.path });
    })
  );

  router.post(
    "/projects",
    asyncRoute(async (req, res) => {
      const body = req.body as Partial<OnboardProjectInput>;
      if (!body.repoPath?.trim()) {
        res.status(400).json({ error: "repoPath is required." });
        return;
      }
      const input: OnboardProjectInput = {
        repoPath: body.repoPath.trim(),
        ...(body.repositoryUrl !== undefined ? { repositoryUrl: body.repositoryUrl } : {})
      };
      if (body.name?.trim()) {
        input.name = body.name.trim();
      }
      const project = await onboardProject(options.root, input);
      // Tailor quick starts and generate a quality-gate config in the background
      // (read-only plan turns); the response does not wait on either. Skip both
      // in test mode so the suite never spawns real codex subprocesses that
      // outlive their temp dirs. Tests that need a generated config call the
      // /quickstarts/regenerate or /quality-gate/regenerate routes with a runner.
      const turns = turnOptions(options);
      if (!turns.wait) {
        startProjectQuickstarts(options.root, project, turns);
        // Await the `generating` write so a project-scoped check plan read issued
        // the moment onboarding responds never sees the `pending` baseline interim.
        await startProjectQualityGate(options.root, project, turns);
      }
      res.json(project);
    })
  );

  router.get("/projects/:id/git-options", asyncRoute(async (req, res) => {
    const project = await getProject(options.root, param(req.params["id"], "id"));
    if (!project) {
      res.status(404).json({ error: "Project not found." });
      return;
    }
    res.set("Cache-Control", "no-store");
    res.json({ dcoSignoff: await gitSignoffEnabled(project.repoPath) });
  }));

  router.patch(
    "/projects/:id",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const body = req.body as UpdateProjectInput;
      const input: UpdateProjectInput = {};
      if (body.delivery !== undefined) input.delivery = body.delivery;
      if (body.executionBudget !== undefined) {
        try {
          input.executionBudget = body.executionBudget === null ? null : validateBudgetPolicy(body.executionBudget);
        } catch {
          res.status(400).json({ error: "Invalid execution budget." });
          return;
        }
      }
      if (body.dcoSignoff !== undefined) {
        if (typeof body.dcoSignoff !== "boolean") {
          res.status(400).json({ error: "DCO sign-off must be on or off." });
          return;
        }
        input.dcoSignoff = body.dcoSignoff;
      }
      if (body.name?.trim()) {
        input.name = body.name.trim();
      }
      if (body.status) {
        input.status = body.status;
      }
      if (body.repoPath !== undefined && body.repoPath.trim()) {
        input.repoPath = body.repoPath.trim();
      }
      if (body.repositoryUrl !== undefined) {
        input.repositoryUrl = body.repositoryUrl;
      }

      if (!(await getProject(options.root, projectId))) {
        res.status(404).json({ error: `Project not found: ${projectId}` });
        return;
      }
      res.json(await updateProject(options.root, projectId, input));
    })
  );

  router.delete(
    "/projects/:id",
    asyncRoute(async (req, res) => {
      await removeProject(options.root, param(req.params["id"], "id"));
      res.json({ deleted: true });
    })
  );

  router.get(
    "/projects/:id/intake/session",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      res.json(await getIntakeSession(options.root, projectScope(projectId)));
    })
  );

  router.post(
    "/projects/:id/intake/reset",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      res.json(await resetIntakeSession(options.root, projectScope(projectId)));
    })
  );

  router.post(
    "/projects/:id/intake/confirm",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      const preference = parseReviewPreference((req.body as { reviewPreference?: unknown } | undefined)?.reviewPreference);
      const turn = await confirmIntakeDraft(options.root, projectScope(projectId), preference);
      res.status(201).json({ turn });
    })
  );

  router.post(
    "/projects/:id/intake/draft/dismiss",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      res.json(await dismissIntakeDraft(options.root, projectScope(projectId)));
    })
  );

  router.post(
    "/projects/:id/intake/messages",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      const scope = projectScope(projectId);
      const body = req.body as { body?: string; attachmentIds?: unknown; reviewPreference?: unknown };
      const attachmentIds = asStringArray(body.attachmentIds);
      const reviewPreference = parseReviewPreference(body.reviewPreference);
      const message = await addIntakeMessage(options.root, {
        author: "operator",
        body: body.body ?? "",
        ...(attachmentIds ? { attachmentIds } : {}),
        ...(reviewPreference ? { reviewPreference } : {})
      }, scope);
      startIntakeQueue(options.root, { ...turnOptions(options), scope });
      res.status(202).json({ message, session: await getIntakeSession(options.root, scope) });
    })
  );

  router.post(
    "/projects/:id/intake/queue/:itemId/retry",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      const scope = projectScope(projectId);
      const itemId = param(req.params["itemId"], "itemId");
      const session = await retryIntakeQueueItem(options.root, scope, itemId, turnOptions(options));
      res.json({ session });
    })
  );

  router.post(
    "/projects/:id/jobs/:jobName/run",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const jobName = param(req.params["jobName"], "jobName");
      const invocation = manualRequest(req.body?.requestId);
      if (!invocation) {
        res.status(400).json({ error: "Invalid job request ID." });
        return;
      }
      res.json(await runProjectJob(options.root, projectId, jobName, invocation));
    })
  );

  router.post(
    "/projects/:id/jobs/:jobName/run-mode",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const jobName = param(req.params["jobName"], "jobName");
      const body = req.body as { runMode?: AutonomyRunMode };
      res.json(
        await setProjectJobRunMode(options.root, projectId, jobName, body.runMode ?? "manual")
      );
    })
  );

  router.get(
    "/projects/:id/quickstarts",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      res.json(await readProjectQuickstarts(options.root, projectId));
    })
  );

  router.post(
    "/projects/:id/quickstarts/regenerate",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const project = await getProject(options.root, projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const opts = turnOptions(options);
      if (opts.wait) {
        res.json(await generateProjectQuickstarts(options.root, project, opts));
        return;
      }
      startProjectQuickstarts(options.root, project, opts);
      res.json(await readProjectQuickstarts(options.root, projectId));
    })
  );

  router.get(
    "/projects/:id/quality-gate",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      await requireProject(options.root, projectId);
      res.json(await readProjectQualityGate(options.root, projectId));
    })
  );

  router.post(
    "/projects/:id/quality-gate/regenerate",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const project = await getProject(options.root, projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const opts = turnOptions(options);
      if (opts.wait) {
        res.json(await generateProjectQualityGate(options.root, project, opts));
        return;
      }
      await startProjectQualityGate(options.root, project, opts);
      res.json(await readProjectQualityGate(options.root, projectId));
    })
  );

  router.post(
    "/projects/:id/quality-gate/run",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const project = await getProject(options.root, projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const body = req.body as { check?: unknown } | undefined;
      const checkName = typeof body?.check === "string" && body.check.trim() ? body.check.trim() : undefined;
      // Synchronous: each check has its own timeout, so a hung check can't block
      // forever. Run-all is bounded by N x per-check timeout; long suites simply
      // keep the request open until they finish.
      const summary = await runProjectGateChecks(options.root, projectId, project.repoPath, checkName);
      // Persist the last FULL run so the project self-improvement agent sees actual
      // pass/fail. Single-check spot checks are transient and don't overwrite it.
      if (!checkName) {
        await writeProjectQualityGateRun(options.root, projectId, {
          runAt: new Date().toISOString(),
          outcome: summary.outcome,
          pass: summary.pass,
          results: summary.results,
          repoPath: project.repoPath
        });
      }
      res.json(summary);
    })
  );

  router.put(
    "/projects/:id/quality-gate/checks",
    asyncRoute(async (req, res) => {
      const projectId = param(req.params["id"], "id");
      const project = await getProject(options.root, projectId);
      if (!project) throw new Error(`Project not found: ${projectId}`);
      const validation = validateGateChecks((req.body as { checks?: unknown } | undefined)?.checks);
      if (!validation.ok) {
        res.status(400).json({ error: "Invalid quality-gate checks.", details: validation.errors });
        return;
      }
      // Operator-curated checks override whatever the agent produced. The gate becomes
      // ready (or incomplete if all checks were removed); a later Regenerate overwrites
      // these edits with fresh agent output, which is the intended escape hatch.
      const current = await readProjectQualityGate(options.root, projectId);
      const checks = validation.checks as QualityGateCheck[];
      const updated: QualityGateFile = {
        status: checks.length > 0 ? "ready" : "incomplete",
        checks,
        rationale: checks.length > 0 ? "Operator-curated quality-gate checks." : "All checks removed.",
        repoPath: project.repoPath,
        generatedAt: new Date().toISOString(),
        ...(current.intel ? { intel: current.intel } : {}),
        ...(checks.length === 0 ? { needsResolution: ["All checks were removed. Add checks or Regenerate."] } : {})
      };
      await writeQualityGate(options.root, projectId, updated);
      res.json(updated);
    })
  );

  return router;
}
