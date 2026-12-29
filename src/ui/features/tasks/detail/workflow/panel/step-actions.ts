import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { toast, errorToast } from "@ui/overlays/toast.js";
import { confirm } from "@ui/overlays/confirm.js";

export async function completeInteractiveTurn(
  taskId: string,
  outcome: "done" | "blocked",
  note: string,
  runId: string | undefined
): Promise<void> {
  await api(`/api/tasks/${taskId}/interactive/complete`, {
    method: "POST",
    body: JSON.stringify({
      outcome,
      ...(runId ? { runId } : {}),
      ...(note.trim() ? { note: note.trim() } : {})
    })
  });
  toast(outcome === "done" ? "Step marked done" : "Step blocked", { tone: "success" });
  requestRefresh();
}

export async function setStepAgent(taskId: string, stepId: string, agent: string): Promise<void> {
  try {
    if (agent) {
      await api(`/api/tasks/${taskId}/stage-agents/${encodeURIComponent(stepId)}`, {
        method: "POST",
        body: JSON.stringify({ agent })
      });
      toast(`Agent set to ${agent} for this step`, { tone: "success" });
    } else {
      await api(`/api/tasks/${taskId}/stage-agents/${encodeURIComponent(stepId)}`, {
        method: "DELETE"
      });
      toast("Using workflow default agent for this step", { tone: "success" });
    }
    requestRefresh();
  } catch (err) {
    errorToast((err as Error).message);
  }
}

export async function setStepEffort(taskId: string, stepId: string, effort: string): Promise<void> {
  try {
    if (effort) {
      await api(`/api/tasks/${taskId}/stage-effort/${encodeURIComponent(stepId)}`, {
        method: "POST",
        body: JSON.stringify({ effort })
      });
      toast(`Effort set to ${effort} for this step`, { tone: "success" });
    } else {
      await api(`/api/tasks/${taskId}/stage-effort/${encodeURIComponent(stepId)}`, {
        method: "DELETE"
      });
      toast("Using default effort for this step", { tone: "success" });
    }
    requestRefresh();
  } catch (err) {
    errorToast((err as Error).message);
  }
}

export async function setStepModel(taskId: string, stepId: string, poolId: string): Promise<void> {
  try {
    if (poolId) {
      const preview = await api<{ warnings?: Array<{ message: string; requiresConfirmation: boolean }> }>(
        `/api/tasks/${taskId}/stage-model-pools/${encodeURIComponent(stepId)}/preview`,
        { method: "POST", body: JSON.stringify({ poolId }) }
      );
      const warnings = preview?.warnings?.filter((warning) => warning.requiresConfirmation) ?? [];
      if (warnings.length) {
        const ok = await confirm({
          title: "Pin this model?",
          message: warnings.map((warning) => warning.message).join(" "),
          confirmLabel: "Pin anyway",
          tone: "danger"
        });
        if (!ok) return;
        await api(`/api/tasks/${taskId}/stage-model-pools/${encodeURIComponent(stepId)}`, {
          method: "POST",
          body: JSON.stringify({ poolId, acknowledgeWarnings: true })
        });
      } else {
        await api(`/api/tasks/${taskId}/stage-model-pools/${encodeURIComponent(stepId)}`, {
          method: "POST",
          body: JSON.stringify({ poolId })
        });
      }
      toast("Model pinned for this step", { tone: "success" });
    } else {
      await api(`/api/tasks/${taskId}/stage-model-pools/${encodeURIComponent(stepId)}`, {
        method: "DELETE"
      });
      toast("Using default model for this step", { tone: "success" });
    }
    requestRefresh();
  } catch (err) {
    errorToast((err as Error).message);
  }
}

/** Approve the exact plan version the operator read. Returns false on failure. */
export async function approvePlanVersion(taskId: string, version: number, contract?: unknown): Promise<boolean> {
  try {
    await api(`/api/tasks/${taskId}/approve-plan`, {
      method: "POST",
      body: JSON.stringify({ version, ...(contract !== undefined ? { contract } : {}) })
    });
    toast("Plan approved", { tone: "success" });
    requestRefresh();
    return true;
  } catch (error) {
    errorToast((error as Error).message);
    requestRefresh();
    return false;
  }
}

export async function requestPlanChanges(taskId: string, version: number, feedback: string): Promise<boolean> {
  try {
    await api(`/api/tasks/${taskId}/request-plan-changes`, {
      method: "POST",
      body: JSON.stringify({ version, feedback })
    });
    toast("Plan changes requested", { tone: "success" });
    requestRefresh();
    return true;
  } catch (error) {
    errorToast((error as Error).message);
    requestRefresh();
    return false;
  }
}

/** Continue a quota-blocked step on another model: a reasoning exception when allowed, else a pin. */
export async function continueWithRoute(
  taskId: string,
  stepId: string,
  route: { toolId: string; modelPoolId: string },
  allowQualityException: boolean
): Promise<void> {
  if (!allowQualityException) {
    // Same path as the Agent and model dialog, so pin warnings still ask first.
    await setStepAgent(taskId, stepId, route.toolId);
    await setStepModel(taskId, stepId, route.modelPoolId);
    return;
  }
  try {
    await api(`/api/tasks/${encodeURIComponent(taskId)}/stage-reasoning-exceptions/${encodeURIComponent(stepId)}`, {
      method: "POST", body: JSON.stringify({ poolId: route.modelPoolId })
    });
    toast("Model accepted for this step.", { tone: "success" });
    requestRefresh();
  } catch (error) {
    errorToast((error as Error).message);
  }
}
