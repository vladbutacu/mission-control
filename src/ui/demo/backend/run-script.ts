import type { RunEvent } from "@harness/core/runs/events.ts";

type Beat = Pick<RunEvent, "type" | "text" | "tool" | "toolInput" | "exitCode">;

/** What the agent does in a run, in order. Text is made up for the demo. */
const SCRIPTS: Record<string, Beat[]> = {
  "run-csv-export": [
    { type: "agent_status", text: "Started Claude on the implement step" },
    { type: "thinking_delta", text: "The table keeps its rows in `useReportRows`. The export can read the same array, so it always matches what is on screen. " },
    { type: "tool_call", tool: "Read", toolInput: { file_path: "src/reports/ReportsTable.tsx" } },
    { type: "tool_call", tool: "Read", toolInput: { file_path: "src/reports/useReportRows.ts" } },
    { type: "text_delta", text: "I will add `toCsv(rows)` next to the table and a button that downloads it. Cells that contain commas or quotes get quoted." },
    { type: "tool_call", tool: "Edit", toolInput: { file_path: "src/reports/export.ts" } },
    { type: "tool_call", tool: "Edit", toolInput: { file_path: "src/reports/ReportsTable.tsx" } },
    { type: "tool_call", tool: "Bash", toolInput: { command: "npm test -- reports" } },
    { type: "text_delta", text: "Tests pass. Now checking the empty-table case, where the button should be disabled." },
    { type: "tool_call", tool: "Edit", toolInput: { file_path: "src/reports/ReportsTable.tsx" } },
    { type: "tool_call", tool: "Bash", toolInput: { command: "npm run lint" } },
    { type: "text_delta", text: "Lint is clean. Writing the last test for quoted cells." }
  ],
  "run-pdf-renderer": [
    { type: "agent_status", text: "Started Claude on the implement step" },
    { type: "tool_call", tool: "Read", toolInput: { file_path: "src/invoices/render.ts" } },
    { type: "text_delta", text: "Replacing the old renderer call with `renderPdf()`. Page size and margins stay the same." },
    { type: "tool_call", tool: "Edit", toolInput: { file_path: "src/invoices/render.ts" } },
    { type: "tool_call", tool: "Bash", toolInput: { command: "npm test -- invoice-snapshots" } }
  ]
};

const FALLBACK: Beat[] = [
  { type: "agent_status", text: "Started the step" },
  { type: "tool_call", tool: "Read", toolInput: { file_path: "README.md" } },
  { type: "text_delta", text: "Read the project notes and the relevant files. The result was saved for you to review." },
  { type: "done", exitCode: 0 }
];

/**
 * Events for a run. A finished run replays all at once. A running run gets the
 * events its start time says have happened, then `rest` for the timer to emit.
 */
export function runEvents(runId: string, running: boolean, startedAt: number, now: number): { past: RunEvent[]; rest: Beat[] } {
  const script = SCRIPTS[runId] ?? FALLBACK;
  const spacing = 20_000;
  const happened = running ? Math.max(1, Math.min(script.length - 1, Math.floor((now - startedAt) / spacing))) : script.length;
  const past = script.slice(0, happened).map((beat, index) => ({
    ...beat,
    seq: index + 1,
    at: new Date(startedAt + index * spacing).toISOString()
  }));
  return { past, rest: running ? script.slice(happened) : [] };
}
