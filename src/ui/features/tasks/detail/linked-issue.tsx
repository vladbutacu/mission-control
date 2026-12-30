import { useState, useEffect } from "preact/hooks";
import { api } from "@ui/data/api.js";
import type { Row } from "@ui/shared/components/issue-details.js";

export function useLinkedIssue(taskId?: string) {
  const [row, setRow] = useState<Row | null>(null);
  useEffect(() => {
    setRow(null);
    if (!taskId) return;
    const url = "/api/projects/backlog/linked/" + encodeURIComponent(taskId);
    let revision = 0;
    async function refresh() {
      const current = ++revision;
      const next = await api<Row>(url).catch(() => null);
      if (revision === current) setRow(next ?? null);
    }
    void refresh();
    document.addEventListener("harness:backlog-invalidated", refresh);
    return () => {
      revision++;
      document.removeEventListener("harness:backlog-invalidated", refresh);
    };
  }, [taskId]);
  return row;
}
