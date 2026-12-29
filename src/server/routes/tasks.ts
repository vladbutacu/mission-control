import { createTaskSettingsRouter } from "./task-settings.ts";
import { Router } from "express";
import { TaskAttemptConflict } from "../../core/tasks/errors.ts";
import { createTaskDeletionRouter } from "./task-deletion.ts";
import { createTaskTurnsRouter } from "./task-turns.ts";
import { createTaskUsageRouter } from "./task-usage.ts";

import {
  runTaskTurn
} from "../../daemon/processor.ts";
import {
  approvePlanForImplementation,
  approveTask,
  cancelTask,
  createTask,
  getTask,
  requeueTask,
  clearTaskStageAgentOverride,
  clearTaskStageEffortOverride,
  clearTaskStageModelPoolOverride,
  clearTaskStageReasoningException,
  acceptTaskStageReasoningException,
  setPmStatusOverride,
  setTaskStageAgentOverride,
  setTaskStageEffortOverride,
  setTaskStageModelPoolOverride,
  updateTask,
  updateTaskFields
} from "../../core/tasks/tasks.ts";
import { revertTaskToWorkflowStep } from "../../core/tasks/workflow-revert.ts";
import { PlanDecisionConflict, requestVersionedPlanChanges } from "../../core/tasks/plan-decisions.ts";
import { acknowledgeFinalArtifact, requestFinalArtifactChanges, FinalArtifactConflict } from "../../core/tasks/final-artifacts.ts";
import {
  applyWorkflowNodeAction,
  nodeActionAllowed,
  type WorkflowNodeAction
} from "../../core/workflows/node-actions.ts";
import { isTaskRunning } from "../../core/tasks/status.ts";
import { loadAgentConfig } from "../../core/agents/config/store.ts";
import { loadWorkflow } from "../../core/workflows/index.ts";
import { isRegisteredAgent, isRegisteredModelPool, unregisteredAgentMessage, unregisteredModelPoolMessage } from "../../core/agents/stage-agents.ts";
import {
  inspectStepRoutingDecision,
  previewTaskStageModelPoolPin
} from "../../core/runs/routing-inspect.ts";
import { abortInflightTurn, listInflightTaskIds } from "../../runtime/sessions.ts";
import {
  completeInteractiveTurn,
  getInteractiveWait,
  listInteractiveWaits
} from "../../terminal/interactive-control.ts";
import type { ToolId, CreateTaskInput, HarnessTask, PmStatus } from "../../core/types.ts";
import { isEffortLevel } from "../../core/types.ts";
import { asyncRoute, asStringArray, param, turnOptions, type ServerOptions } from "./helpers.ts";

async function runtimeRoutingForRoute(options: ServerOptions) {
  if (!options.testMode) return undefined;
  const bundle = await loadAgentConfig(options.root);
  return {
    installedToolIds: new Set(bundle.tools.filter((tool) => tool.enabled).map((tool) => tool.id)),
    unavailableToolIds: new Set<ToolId>()
  };
}

export function createTasksRouter(options: ServerOptions): Router {
  const router = Router();
  const runTurnOptions = turnOptions(options);

  router.post(
    "/tasks",
    asyncRoute(async (req, res) => {
      const body = req.body as CreateTaskInput;
      if (body.upstream || ["github", "gitlab", "clickup"].includes(body.source)) {
        res.status(400).json({ error: "Select a discovered issue to link an upstream ticket." });
        return;
      }
      const attachmentIds = asStringArray(body.attachmentIds);
      const task = await createTask(options.root, {
        ...body,
        ...(attachmentIds ? { attachmentIds } : {})
      });
      res.status(201).json(task);
    })
  );

  router.post(
    "/tasks/:id/approve",
    asyncRoute(async (req, res) => {
      const body = req.body as { expectedRunId?: unknown; expectedStepId?: unknown } | undefined;
      if ((typeof body?.expectedRunId !== "string" && body?.expectedRunId !== null) ||
          (typeof body?.expectedStepId !== "string" && body?.expectedStepId !== null)) {
        res.status(400).json({ error: "Expected run and step are required." });
        return;
      }
      try {
        res.json(await approveTask(options.root, param(req.params["id"], "id"), "operator", {
          runId: body.expectedRunId,
          stepId: body.expectedStepId
        }));
      } catch (error) {
        if (!(error instanceof TaskAttemptConflict)) throw error;
        res.status(409).json({ code: "STALE_ATTEMPT", error: error.message });
      }
    })
  );

  router.post(
    "/tasks/:id/approve-plan",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { version?: number; contract?: unknown; expectedRunId?: unknown; expectedStepId?: unknown; expectedUpdatedAt?: unknown } | undefined;
      const current = await getTask(options.root, id);
      if (!current) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      const expected = current.workflowRun?.reviewPolicy ? undefined :
        typeof body?.expectedRunId === "string" || body?.expectedRunId === null
          ? typeof body?.expectedStepId === "string" && typeof body.expectedUpdatedAt === "string"
            ? { runId: body.expectedRunId as string | null, stepId: body.expectedStepId, updatedAt: body.expectedUpdatedAt }
            : null
          : null;
      if (!current.workflowRun?.reviewPolicy && !expected) {
        res.status(400).json({ error: "Expected run, step, and plan revision are required." });
        return;
      }
      let task;
      try {
        task = await approvePlanForImplementation(options.root, id, body?.version, "operator", body?.contract, expected ?? undefined);
      } catch (error) {
        if (!(error instanceof PlanDecisionConflict)) throw error;
        res.status(409).json({ code: "STALE_ATTEMPT", error: error.message });
        return;
      }
      if (task.workflowRun?.reviewPolicy) {
        res.json({ task, turn: null });
        return;
      }
      const turn = await runTaskTurn(options.root, id, runTurnOptions);
      if (!turn) {
        res.status(409).json({ error: "Task could not start the implement turn.", task });
        return;
      }
      res.json({ task: (await getTask(options.root, id)) ?? task, turn });
    })
  );

  router.post(
    "/tasks/:id/request-plan-changes",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { version?: number; feedback?: string } | undefined;
      const task = await requestVersionedPlanChanges(options.root, id, body?.version, body?.feedback ?? "", "operator");
      res.json({ task });
    })
  );

  router.post(
    "/tasks/:id/acknowledge-artifact",
    asyncRoute(async (req, res) => {
      const version = (req.body as { version?: number } | undefined)?.version;
      try {
        res.json(await acknowledgeFinalArtifact(options.root, param(req.params["id"], "id"), version));
      } catch (error) {
        if (!(error instanceof FinalArtifactConflict)) throw error;
        res.status(409).json({ error: error.message });
      }
    })
  );

  router.post(
    "/tasks/:id/request-artifact-changes",
    asyncRoute(async (req, res) => {
      const body = req.body as { version?: number; feedback?: string } | undefined;
      try {
        res.json({ task: await requestFinalArtifactChanges(options.root, param(req.params["id"], "id"), body?.version, body?.feedback ?? "") });
      } catch (error) {
        if (!(error instanceof FinalArtifactConflict)) throw error;
        res.status(409).json({ error: error.message });
      }
    })
  );

  router.post(
    "/tasks/:id/cancel",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const task = await getTask(options.root, id);
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      abortInflightTurn(id);
      res.json(await cancelTask(options.root, id));
    })
  );

  /**
   * Complete an interactive (PTY) authoring turn. The agent TUI stays open until
   * the operator marks Done or Blocked — process exit alone does not advance.
   */
  router.post(
    "/tasks/:id/interactive/complete",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { outcome?: string; note?: string; runId?: string };
      const outcomeRaw = (body.outcome ?? "").trim().toLowerCase();
      if (outcomeRaw !== "done" && outcomeRaw !== "blocked") {
        res.status(400).json({ error: "outcome must be 'done' or 'blocked'." });
        return;
      }
      const note = typeof body.note === "string" ? body.note.trim() : undefined;
      const wait = getInteractiveWait(id);
      if (!wait) {
        res.status(409).json({
          error: "No interactive turn is waiting for this task.",
          interactiveSessions: listInteractiveWaits()
        });
        return;
      }
      if (wait.runId !== body.runId) {
        res.status(409).json({ code: "STALE_ATTEMPT", error: "This interactive run is no longer current. Refresh the ticket." });
        return;
      }
      const ok = completeInteractiveTurn(id, {
        kind: outcomeRaw,
        ...(note ? { note } : {})
      });
      if (!ok) {
        res.status(409).json({ error: "Interactive turn could not be completed." });
        return;
      }
      // Runner owns PTY teardown after the waiter resolves.
      res.json({ completed: true, outcome: outcomeRaw, taskId: id });
    })
  );

  router.post(
    "/tasks/:id/requeue",
    asyncRoute(async (req, res) => {
      res.json(await requeueTask(options.root, param(req.params["id"], "id"), "operator"));
    })
  );

  router.patch(
    "/tasks/:id",
    asyncRoute(async (req, res) => {
      const updates = req.body as Partial<
        Pick<HarnessTask, "title" | "description" | "agent" | "effort" | "statusOverride">
      >;
      res.json(await updateTaskFields(options.root, param(req.params["id"], "id"), updates));
    })
  );

  router.post(
    "/tasks/:id/workflow-step",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { stepId?: string; action?: WorkflowNodeAction };
      const stepId = body.stepId?.trim();
      const action = body.action;
      if (!stepId || !action || !["approve", "jump", "rollback", "skip"].includes(action)) {
        res.status(400).json({ error: "stepId and action (approve|jump|rollback|skip) are required." });
        return;
      }
      const task = await getTask(options.root, id);
      if (!task?.workflowRun) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      const workflow = await loadWorkflow(options.root, task.workflowRun.workflowId);
      const updated = await updateTask(options.root, id, (current) => {
        const running = isTaskRunning(current, listInflightTaskIds());
        const nextRun = nodeActionAllowed(workflow, current, stepId, action, { running })
          ? applyWorkflowNodeAction(workflow, current, stepId, action) : null;
        if (!nextRun) {
          throw new PlanDecisionConflict(`Action ${action} is not allowed on step ${stepId}.`);
        }
        return { ...current, workflowRun: nextRun, updatedAt: new Date().toISOString() };
      });
      res.json(updated);
    })
  );

  router.post(
    "/tasks/:id/revert-step",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as { stepId?: string; message?: string; run?: boolean; attachmentIds?: unknown };
      const stepId = body.stepId?.trim();
      const attachmentIds = asStringArray(body.attachmentIds);
      if (!stepId) {
        res.status(400).json({ error: "stepId is required." });
        return;
      }
      const current = await getTask(options.root, id);
      if (!current?.workflowRun) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      if (isTaskRunning(current, listInflightTaskIds())) {
        res.status(409).json({ error: "Cannot revert while the task is running. Stop it first." });
        return;
      }

      let task: HarnessTask;
      try {
        task = await revertTaskToWorkflowStep(options.root, id, stepId, {
          ...(body.message !== undefined ? { message: body.message } : {}),
          ...(attachmentIds ? { attachmentIds } : {})
        });
      } catch (error) {
        res.status(409).json({ error: (error as Error).message });
        return;
      }

      let turn: { runId: string; execution: string } | null = null;
      if (body.run !== false) {
        turn = await runTaskTurn(options.root, id, runTurnOptions);
      }
      res.json({ task: (await getTask(options.root, id)) ?? task, turn });
    })
  );

  router.post(
    "/tasks/:id/stage-agents/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      const agent = (req.body as { agent?: string }).agent;
      if (!agent || !(await isRegisteredAgent(options.root, agent))) {
        res.status(400).json({ error: unregisteredAgentMessage(agent ?? "") });
        return;
      }
      res.json(
        await setTaskStageAgentOverride(options.root, id, stage, agent as ToolId)
      );
    })
  );

  router.delete(
    "/tasks/:id/stage-agents/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      res.json(await clearTaskStageAgentOverride(options.root, id, stage));
    })
  );

  router.post(
    "/tasks/:id/stage-effort/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      const effort = (req.body as { effort?: string }).effort;
      if (!isEffortLevel(effort)) {
        res.status(400).json({ error: `Invalid effort level: ${String(effort ?? "")}` });
        return;
      }
      res.json(await setTaskStageEffortOverride(options.root, id, stage, effort));
    })
  );

  router.delete(
    "/tasks/:id/stage-effort/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      res.json(await clearTaskStageEffortOverride(options.root, id, stage));
    })
  );

  router.get(
    "/tasks/:id/steps/:stepId/routing",
    asyncRoute(async (req, res) => {
      const task = await getTask(options.root, param(req.params["id"], "id"));
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      const view = await inspectStepRoutingDecision(
        options.root,
        task,
        param(req.params["stepId"], "stepId"),
        await runtimeRoutingForRoute(options)
      );
      if (!view) {
        res.status(404).json({ error: "No routing decision available for this step." });
        return;
      }
      res.json(view);
    })
  );

  router.post(
    "/tasks/:id/stage-reasoning-exceptions/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      const poolId = (req.body as { poolId?: string }).poolId;
      if (!poolId) {
        res.status(400).json({ error: "poolId is required." });
        return;
      }
      if (!(await getTask(options.root, id))) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      try {
        res.json(await acceptTaskStageReasoningException(
          options.root, id, stage, poolId, await runtimeRoutingForRoute(options)
        ));
      } catch (error) {
        res.status(409).json({ error: error instanceof Error ? error.message : String(error) });
      }
    })
  );

  router.delete(
    "/tasks/:id/stage-reasoning-exceptions/:stage",
    asyncRoute(async (req, res) => {
      res.json(await clearTaskStageReasoningException(
        options.root,
        param(req.params["id"], "id"),
        param(req.params["stage"], "stage")
      ));
    })
  );

  router.post(
    "/tasks/:id/stage-model-pools/:stage/preview",
    asyncRoute(async (req, res) => {
      const task = await getTask(options.root, param(req.params["id"], "id"));
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      const poolId = (req.body as { poolId?: string }).poolId;
      if (!poolId) {
        res.status(400).json({ error: "poolId is required." });
        return;
      }
      const preview = await previewTaskStageModelPoolPin(
        options.root,
        task,
        param(req.params["stage"], "stage"),
        poolId,
        await runtimeRoutingForRoute(options)
      );
      if (!preview.ok) {
        res.status(400).json({ error: preview.error });
        return;
      }
      res.json(preview);
    })
  );

  router.post(
    "/tasks/:id/stage-model-pools/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      const body = req.body as { poolId?: string; acknowledgeWarnings?: boolean };
      const poolId = body.poolId;
      if (!poolId || !(await isRegisteredModelPool(options.root, poolId))) {
        res.status(400).json({ error: unregisteredModelPoolMessage(poolId ?? "") });
        return;
      }
      const task = await getTask(options.root, id);
      if (!task) {
        res.status(404).json({ error: "Task not found." });
        return;
      }
      const preview = await previewTaskStageModelPoolPin(
        options.root, task, stage, poolId, await runtimeRoutingForRoute(options)
      );
      if (!preview.ok) {
        res.status(400).json({ error: preview.error });
        return;
      }
      const needsConfirm = preview.warnings.some((warning) => warning.requiresConfirmation);
      if (needsConfirm && body.acknowledgeWarnings !== true) {
        res.status(409).json({
          error: "Pin requires confirmation.",
          warnings: preview.warnings
        });
        return;
      }
      res.json(await setTaskStageModelPoolOverride(options.root, id, stage, poolId));
    })
  );

  router.delete(
    "/tasks/:id/stage-model-pools/:stage",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const stage = param(req.params["stage"], "stage");
      res.json(await clearTaskStageModelPoolOverride(options.root, id, stage));
    })
  );

  router.post(
    "/tasks/:id/pm-status",
    asyncRoute(async (req, res) => {
      const body = req.body as { value?: PmStatus };
      const value = body.value;
      if (!value || !["backlog", "in_progress", "in_review", "done"].includes(value)) {
        res.status(400).json({ error: "value must be backlog, in_progress, in_review, or done." });
        return;
      }
      res.json(await setPmStatusOverride(options.root, param(req.params["id"], "id"), value));
    })
  );

  router.use(createTaskSettingsRouter(options));
  router.use(createTaskDeletionRouter(options));
  router.use(createTaskTurnsRouter(options));
  router.use(createTaskUsageRouter(options));

  return router;
}
