import { useState } from "preact/hooks";
import { api } from "@ui/data/api.js";
import { checkDiagnostic, needsCheckLog } from "../../../../core/review/check-diagnostics.ts";

export function CheckDetails({ reason, runId }: { reason: string; runId: string | undefined }) {
  const [recovered, setRecovered] = useState<string>();
  const [loading, setLoading] = useState(false);
  const excerpt = checkDiagnostic(reason);

  async function recover() {
    if (!runId || loading || recovered || !needsCheckLog(reason)) return;
    setLoading(true);
    try {
      const log = await api<{ chunk: string }>(`/api/runs/${encodeURIComponent(runId)}/tail?since=0`);
      setRecovered(checkDiagnostic(reason, log?.chunk));
    } catch {
      // Older runs can outlive their log files. Keep the stored excerpt available.
    } finally {
      setLoading(false);
    }
  }

  return (
    <div class="tk-sig-more">
      <details onToggle={(event) => { if (event.currentTarget.open) void recover(); }}>
        <summary>Check details</summary>
        <pre style={{ maxHeight: "14rem", overflow: "auto", whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
          {loading ? "Reading the check log…" : recovered ?? (excerpt || reason)}
        </pre>
      </details>
    </div>
  );
}
