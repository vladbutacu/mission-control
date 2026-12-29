import { useState, useEffect } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { IssueDetails, type Row } from "@ui/shared/components/issue-details.js";

export function LinkedIssueDetails({ taskId }: { taskId: string }) {
  const [row, setRow] = useState<Row | null>(null);
  useEffect(() => {
    let revision = 0;
    async function refresh() {
      const current = ++revision;
      const next = await api<Row>("/api/projects/backlog/linked/" + encodeURIComponent(taskId)).catch(() => null);
      if (revision === current) setRow(next ?? null);
    }
    void refresh();
    document.addEventListener("harness:backlog-invalidated", refresh);
    return () => {
      revision++;
      document.removeEventListener("harness:backlog-invalidated", refresh);
    };
  }, [taskId]);
  if (!row) return null;
  return <div style={{ overflowWrap: "anywhere" }}>
    <div class="backlog-meta">
      {row.labels.map(label => <span class="badge" key={label}>{label}</span>)}
      {row.priority && !row.labels.includes(row.priority) && <span>Priority {row.priority}</span>}
    </div>
    <IssueDetails row={row} />
  </div>;
}
