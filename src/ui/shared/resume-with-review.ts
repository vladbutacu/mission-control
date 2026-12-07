import type { HarnessTask } from "@ui/app/types.js";
import { api } from "@ui/data/api.js";
import { confirm } from "@ui/overlays/confirm.js";

export async function resumeWithReview(task: HarnessTask, beforeResume?: () => Promise<unknown>) {
  const url = "/api/tasks/" + task.id;
  const preview = task.blockedReason && task.activeSteeringAttempt?.phase === "finished"
    ? await api<{ token: string; files: string[] }>(url + "/retry-preview") : null;
  if (preview && !await confirm({
    title: "Retry with existing edits?",
    message: "Mission Control will back up these files locally. The agent can edit them and submit them with this ticket.",
    listItems: preview.files,
    confirmLabel: "Back up and retry"
  })) return false;
  await beforeResume?.();
  await api(`/api/tasks/${task.id}/resume`, {
    method: "POST",
    ...(preview ? { body: JSON.stringify({ retryToken: preview.token }) } : {})
  });
  return true;
}
