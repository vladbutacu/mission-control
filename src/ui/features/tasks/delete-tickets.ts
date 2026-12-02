import { taskIsRunning } from "@ui/app/task-status.js";
import { ui } from "@ui/app/state.js";
import type { HarnessTask } from "@ui/app/types.js";
import { api } from "@ui/data/api.js";
import { requestRefresh } from "@ui/data/refresh.js";
import { confirm } from "@ui/overlays/confirm.js";
import { errorToast, toast } from "@ui/overlays/toast.js";

interface BulkDeleteResult {
  deleted: number;
  failures?: Array<{ id: string; error: string }>;
}

export async function confirmDeleteTickets(tasks: HarnessTask[]): Promise<string[]> {
  if (!tasks.length) return [];
  const label = tasks.length === 1 ? `“${tasks[0]!.title}”` : `${tasks.length} tickets`;
  const runNotice = tasks.some(taskIsRunning) ? " Active runs will stop before their tickets are deleted." : "";
  if (!await confirm({
    title: `Delete ${label}?`,
    message: `Run history and shared project memory are kept.${runNotice}`,
    confirmLabel: "Delete",
    tone: "danger"
  })) return [];

  const ids = tasks.map(({ id }) => id);
  try {
    let count = 1;
    let failures: NonNullable<BulkDeleteResult["failures"]> = [];
    if (ids.length === 1) {
      await api(`/api/tasks/${ids[0]}`, { method: "DELETE" });
    } else {
      const result = await api<BulkDeleteResult>("/api/tasks/delete", { method: "POST", body: JSON.stringify({ ids }) });
      count = result?.deleted ?? 0;
      failures = result?.failures ?? [];
    }
    const failedIds = new Set(failures.map(({ id }) => id));
    const removed = ids.filter((id) => !failedIds.has(id));
    for (const id of removed) ui.selectedTaskIds.delete(id);
    if (failures.length) {
      const details = failures.map(({ id, error }) => `${tasks.find((task) => task.id === id)?.title ?? id} (${error})`);
      errorToast(`Could not delete ${details.join(", ")}`);
    }
    if (count) toast(`Deleted ${count === 1 ? "1 ticket" : `${count} tickets`}.`);
    return removed;
  } catch (error) {
    errorToast(`Could not delete ${label}. ${(error as Error).message}`);
    return [];
  } finally {
    requestRefresh();
  }
}
