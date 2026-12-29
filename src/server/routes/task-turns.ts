import { TaskAttemptConflict } from "../../core/tasks/errors.ts";
import { Router } from "express";
import { withAttachmentReferences } from "../../core/attachments/store.ts";
import { isAwaitingOperator } from "../../core/tasks/status.ts";
import { addTaskMessage, getTask, preparePlanRefinementTurn } from "../../core/tasks/tasks.ts";
import type { HarnessTask } from "../../core/types.ts";
import { loadWorkflow } from "../../core/workflows/index.ts";
import { usesStructuredExecution } from "../../core/workflows/review-policy.ts";
import { retryPreview } from "../../daemon/retry-edits.ts";
import { resumeTask, processNextApprovedTask, runOperatorFollowupTurn, runTaskTurn } from "../../daemon/processor.ts";
import { deliverOperatorMessageToLiveTurn } from "../../runtime/sessions.ts";
import { SteeringConflictError, submitSteeringCommand } from "../../runtime/steering.ts";
import { asyncRoute, asStringArray, param, turnOptions, type ServerOptions } from "./helpers.ts";

function acceptsExplicitSteering(task: HarnessTask | undefined): boolean {
  const phase = task?.activeSteeringAttempt?.phase;
  return Boolean(task && usesStructuredExecution(task.workflowRun) && (phase === "open" || phase === "settling"));
}

export function createTaskTurnsRouter(options: ServerOptions): Router {
  const router = Router();
  const runTurnOptions = turnOptions(options);
  router.get("/tasks/:id/retry-preview", asyncRoute(async (req, res) => {
    res.set("Cache-Control", "no-store");
    res.json(await retryPreview(options.root, param(req.params["id"], "id")));
  }));
  router.post("/tasks/:id/resume", asyncRoute(async (req, res) => {
    const token = req.body?.retryToken;
    const result = await resumeTask(options.root, param(req.params["id"], "id"), {
      ...runTurnOptions, ...(typeof token === "string" ? { retryToken: token } : {})
    });
    if (!result) {
      res.status(409).json({ error: "Task cannot be resumed (wrong status or attempt cap exceeded)." });
      return;
    }
    res.json(result);
  }));
  router.post(
    "/tasks/:id/messages",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const body = req.body as {
        author?: "operator" | "agent" | "system";
        body?: string;
        stepId?: string;
        noteOnly?: boolean;
        attachmentIds?: unknown;
        targetRunId?: string;
        expectedRunId?: string | null;
        commandId?: unknown;
        requiresPlanReview?: boolean;
      };
      const stepId = body.stepId?.trim() || undefined;
      const attachmentIds = asStringArray(body.attachmentIds);
      const task = await getTask(options.root, id);
      if ((body.author ?? "operator") === "operator" && !body.noteOnly &&
          (body.targetRunId !== undefined || acceptsExplicitSteering(task))) {
        if (typeof body.targetRunId !== "string") {
          res.status(409).json({ code: "STALE_ATTEMPT", error: "Refresh to send a correction to the current attempt." });
          return;
        }
        try {
          const result = await submitSteeringCommand({
            root: options.root, taskId: id, targetRunId: body.targetRunId, commandId: body.commandId, actor: "operator",
            text: typeof body.body === "string" ? body.body : "",
            ...(stepId ? { stepId } : {}),
            ...(attachmentIds ? { attachmentIds } : {}),
            ...(body.requiresPlanReview ? { requiresPlanReview: true } : {})
          });
          res.status(201).json({
            ...result,
            turn: result.steering.status === "acknowledged" ? null : { runId: body.targetRunId, execution: "running" }
          });
        } catch (error) {
          if (!(error instanceof SteeringConflictError)) throw error;
          res.status(409).json({ error: error.message, code: error.code });
        }
        return;
      }

      if (body.expectedRunId !== undefined && body.expectedRunId !== null && typeof body.expectedRunId !== "string") {
        res.status(400).json({ error: "Invalid expected run." });
        return;
      }
      let message;
      try {
        message = await addTaskMessage(options.root, id, {
          author: body.author ?? "operator",
          body: body.body ?? "",
          ...(stepId ? { stepId } : {}),
          ...(attachmentIds ? { attachmentIds } : {}),
          ...(body.expectedRunId !== undefined ? { expectedRunId: body.expectedRunId } : {})
        });
      } catch (error) {
        if (!(error instanceof TaskAttemptConflict)) throw error;
        res.status(409).json({ code: "STALE_ATTEMPT", error: error.message });
        return;
      }

      let turn: { runId: string; execution: string } | null = null;
      if (task && message.author === "operator" && !body.noteOnly) {
        // If a live turn is active and accepts mid-turn input, route the message
        // into the running process instead of scheduling a new turn. Include
        // attachment references so the agent can read the operator's files.
        const live = usesStructuredExecution(task.workflowRun) || body.expectedRunId === null ? { delivered: false } : deliverOperatorMessageToLiveTurn(
          id,
          withAttachmentReferences(body.body ?? "", options.root, message.attachments), body.expectedRunId ?? task.runId
        );
        if (live.delivered) {
          turn = { runId: live.runId ?? "", execution: "running" };
        } else {
          if (body.expectedRunId !== undefined && ((await getTask(options.root, id))?.runId ?? null) !== body.expectedRunId) {
            res.status(409).json({ code: "STALE_ATTEMPT", error: "Run changed. Message saved without delivery." });
            return;
          }
          const prepared = await preparePlanRefinementTurn(options.root, id);
          if (prepared) {
            turn = await runTaskTurn(options.root, id, runTurnOptions);
          } else if (task.workflowRun) {
            const workflow = await loadWorkflow(options.root, task.workflowRun.workflowId);
            if (isAwaitingOperator(task, workflow)) {
              turn = await runTaskTurn(options.root, id, runTurnOptions);
            } else if (!usesStructuredExecution(task.workflowRun)) {
              turn = await runOperatorFollowupTurn(options.root, id, runTurnOptions);
            }
          } else {
            turn = await runOperatorFollowupTurn(options.root, id, runTurnOptions);
          }
        }
      }

      res.status(201).json({ message, turn });
    })
  );

  router.post(
    "/tasks/:id/turn",
    asyncRoute(async (req, res) => {
      const id = param(req.params["id"], "id");
      const result = await runTaskTurn(options.root, id, runTurnOptions);
      if (!result) {
        res.status(409).json({ error: "Task is not in a state where a turn can be run." });
        return;
      }
      res.json(result);
    })
  );

  router.post(
    "/daemon/process-one",
    asyncRoute(async (_req, res) => {
      const result = await processNextApprovedTask(options.root, runTurnOptions);
      if (!result) {
        res.status(204).send();
        return;
      }
      res.json(result);
    })
  );

  return router;
}
