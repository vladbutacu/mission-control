import { reviewTeamPreview, saveReviewTeam } from "../../core/review/team-settings.ts";
import { extendBudget, initialBudget, validateBudgetPolicy } from "../../core/tasks/execution-budget.ts";
import { bindTaskRepoTarget } from "../../core/tasks/repo-binding.ts";
import { launchEditorForTask } from "../../core/editors/launch.ts";
import { isEditorId } from "../../core/editors/registry.ts";
import { Router } from "express";
import { getTask, updateTask } from "../../core/tasks/tasks.ts";
import { isTaskRunning } from "../../core/tasks/status.ts";
import { listInflightTaskIds } from "../../runtime/sessions.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

export function createTaskSettingsRouter(options: ServerOptions) {
  const router = Router();
  router.get("/tasks/:id/review-team", asyncRoute(async (req, res) => {
    const task = await getTask(options.root, param(req.params["id"], "id"));
    if (!task) return void res.status(404).json({ error: "Ticket not found." });
    try {
      res.json(await reviewTeamPreview(options.root, task));
    } catch { res.status(409).json({ error: "Use an idle Code Feature ticket with an available reviewer." }); }
  }));
  router.post("/tasks/:id/review-team", asyncRoute(async (req, res) => {
    const task = await getTask(options.root, param(req.params["id"], "id"));
    if (!task) return void res.status(404).json({ error: "Ticket not found." });
    if (typeof req.body?.ref !== "string") return void res.status(400).json({ error: "Preview the team first." });
    try {
      res.json(await saveReviewTeam(options.root, task, req.body.ref));
    } catch { res.status(409).json({ error: "The ticket or reviewer changed. Preview the team again." }); }
  }));
  router.post(
    "/tasks/:id/execution-budget",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { policy?: unknown; reason?: unknown };
      let policy;
      try {
        policy = validateBudgetPolicy(body.policy);
        if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000) throw new Error();
      } catch {
        res.status(400).json({ error: "A valid budget and operator reason are required." });
        return;
      }
      const reason = body.reason as string;
      const task = await updateTask(options.root, id, current => {
        if (isTaskRunning(current, listInflightTaskIds())) throw new Error("Stop the task before changing its budget.");
        if (!current.executionBudget && (current.turnCount || current.runId)) {
          throw new Error("A budget must be set on the project before a task starts.");
        }
        const state = current.executionBudget ?? initialBudget(policy);
        return { ...current, executionBudget: extendBudget(state, policy, reason, Date.now()), updatedAt: new Date().toISOString() };
      });
      res.json(task);
    })
  );

  router.post(
    "/tasks/:id/bind-repo",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { path?: string };
      const repoPath = body.path?.trim();
      if (!repoPath) {
        res.status(400).json({ error: "path is required." });
        return;
      }

      const current = await getTask(options.root, id);
      if (!current) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      if (isTaskRunning(current, listInflightTaskIds())) {
        res.status(409).json({ error: "Cannot change project while the task is running. Stop it first." });
        return;
      }

      const task = await bindTaskRepoTarget(options.root, id, repoPath);

      res.json({
        task: (await getTask(options.root, id)) ?? task,
        suggestedPath: options.root
      });
    })
  );

  router.post(
    "/tasks/:id/open-in-editor",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const editorId = (req.body as { editor?: string }).editor?.trim();
      if (!editorId || !isEditorId(editorId)) {
        res.status(400).json({ error: "editor is required (vscode, cursor, codex, or kiro)." });
        return;
      }
      const task = await getTask(options.root, id);
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      try {
        const result = await launchEditorForTask({
          root: options.root,
          task,
          editorId,
          ...(options.editorSpawner ? { spawn: options.editorSpawner } : {})
        });
        res.json({ ok: true, editor: result.editorId, worktreePath: result.worktreePath });
      } catch (error) {
        res.status(409).json({ error: (error as Error).message });
      }
    })
  );

  return router;
}
