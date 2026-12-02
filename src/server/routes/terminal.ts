import { Router } from "express";
import path from "node:path";

import { effectiveAiPreference, parseAiPreference } from "../../core/agents/config/preferences.ts";
import { loadHarnessSettings } from "../../core/settings.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { getTask } from "../../core/tasks/tasks.ts";
import { buildInteractiveLaunch, buildShellLaunch } from "../../terminal/interactive-launch.ts";
import { buildPtyEnvironment } from "../../terminal/env.ts";
import { getTerminalSessionManager } from "../../terminal/manager.ts";
import { asyncRoute, param, type ServerOptions } from "./helpers.ts";

interface CreateBody {
  kind?: "shell" | "agent";
  toolId?: string;
  modelPoolId?: string;
  effort?: unknown;
  taskId?: string;
  cwd?: string;
  cols?: number;
  rows?: number;
  label?: string;
}

export function createTerminalRouter(options: ServerOptions): Router {
  const router = Router();

  router.get(
    "/terminal/sessions",
    asyncRoute(async (_req, res) => {
      res.json({ sessions: getTerminalSessionManager().list() });
    })
  );

  router.get(
    "/terminal/sessions/:id",
    asyncRoute(async (req, res) => {
      const session = getTerminalSessionManager().get(param(req.params["id"], "id"));
      if (!session) {
        res.status(404).json({ error: "Terminal session not found." });
        return;
      }
      res.json(session);
    })
  );

  router.post(
    "/terminal/sessions",
    asyncRoute(async (req, res) => {
      const body = (req.body ?? {}) as CreateBody;
      const kind = body.kind === "agent" ? "agent" : "shell";
      const cols = typeof body.cols === "number" ? body.cols : undefined;
      const rows = typeof body.rows === "number" ? body.rows : undefined;

      let cwd = typeof body.cwd === "string" && body.cwd.trim() ? path.resolve(body.cwd) : process.cwd();
      let taskId: string | undefined;
      let runId: string | undefined;

      if (typeof body.taskId === "string" && body.taskId) {
        const task = await getTask(options.root, body.taskId);
        if (!task) {
          res.status(404).json({ error: `Task not found: ${body.taskId}` });
          return;
        }
        taskId = task.id;
        runId = task.runId;
        if (task.workspacePath) {
          cwd = task.workspacePath;
        } else if (task.targets[0]) {
          const t = task.targets[0];
          cwd = t.kind === "directory" ? t.path : path.dirname(t.path);
        }
      }

      const manager = getTerminalSessionManager();

      // Never spawn a second agent/shell for a task that already has a live PTY
      // (including the daemon interactive turn). Attach to that session instead.
      if (taskId) {
        const existing = manager.findByTaskId(taskId);
        if (existing?.alive) {
          res.status(200).json(existing);
          return;
        }
      }

      let command: string;
      let args: string[];
      let env: Record<string, string>;
      let label = body.label;

      if (kind === "shell") {
        const launch = buildShellLaunch(cwd);
        command = launch.command;
        args = launch.args;
        env = buildPtyEnvironment(launch.env);
        label = label ?? "shell";
      } else {
        const overrides = parseAiPreference({ toolId: body.toolId, modelPoolId: body.modelPoolId, effort: body.effort });
        const [config, settings] = await Promise.all([loadAgentConfig(options.root), loadHarnessSettings(options.root)]);
        const choice = effectiveAiPreference(settings, config, "terminal", overrides);
        const toolId = choice.toolId;
        const tool = config.tools.find((entry) => entry.id === toolId && entry.enabled);
        if (!tool) {
          res.status(404).json({ error: `Unknown or disabled tool: ${toolId}` });
          return;
        }
        if (overrides.effort && !tool.supportsEffort) {
          res.status(400).json({ error: `Tool "${toolId}" does not support reasoning effort.` });
          return;
        }
        const pools = config.pools.filter((pool) => pool.toolId === toolId && pool.enabled);
        const pool = (choice.modelPoolId ? pools.find((entry) => entry.id === choice.modelPoolId) : pools[0]) ?? null;
        if (choice.modelPoolId && !pool) {
          res.status(400).json({ error: `Model "${choice.modelPoolId}" is unavailable for "${toolId}". Check Settings → Agents.` });
          return;
        }
        const launch = buildInteractiveLaunch(tool, pool, cwd, choice.effort ? { effort: choice.effort } : {});
        if (!launch) {
          res.status(400).json({
            error: `Tool "${toolId}" has no interactive TUI mode (adapter: ${tool.adapter}).`
          });
          return;
        }
        command = launch.command;
        args = launch.args;
        env = buildPtyEnvironment(launch.env);
        label = label ?? toolId;
      }

      try {
        const session = manager.create({
          command,
          args,
          cwd,
          env,
          ...(cols !== undefined ? { cols } : {}),
          ...(rows !== undefined ? { rows } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          ...(runId !== undefined ? { runId } : {}),
          ...(label !== undefined ? { label } : {})
        });
        res.status(201).json(session);
      } catch (err) {
        res.status(500).json({
          error: err instanceof Error ? err.message : String(err)
        });
      }
    })
  );

  router.delete(
    "/terminal/sessions/:id",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const manager = getTerminalSessionManager();
      const session = manager.get(id);
      if (!session) {
        res.status(404).json({ error: "Terminal session not found." });
        return;
      }
      if (session.runId) await manager.stopAndWait(id);
      manager.dispose(id);
      res.status(204).end();
    })
  );

  return router;
}
