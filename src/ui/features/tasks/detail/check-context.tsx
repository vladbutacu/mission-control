import { taskIsProcessing } from "@ui/app/task-status.js";
import { ui } from "@ui/app/state.js";
import type { HarnessMessage, HarnessTask } from "@ui/app/types.js";

function hostLabel(checks: string): string {
  if (checks.startsWith("Mechanical checks failed")) return "Host checks failed";
  if (checks.includes("Skipped (tooling unavailable)")) return "Some host checks skipped";
  if (checks.startsWith("Mechanical checks passed")) return "Host checks passed";
  if (checks.includes("Nothing was validated")) return "No host checks ran";
  return "No host result recorded";
}

export function CheckContext({ task, message }: { task: HarnessTask; message: HarnessMessage }) {
  if (message.author !== "agent" || !message.stepId) return null;
  const restriction = /sandbox(?: restrictions)? blocked (?:loopback|localhost)( and Keychain access)?/i.exec(message.body);
  if (!restriction && !/listen\s+EPERM[^\n]*(?:127\.0\.0\.1|localhost|::1)/i.test(message.body)) return null;

  // Messages have no run ID. Bound the lookup by the message time so later retries cannot supply a result.
  const run = ui.data?.runs.filter((r) => r.taskId === task.id && r.stepId === message.stepId &&
    r.startedAt <= message.createdAt).sort((a, b) => b.startedAt.localeCompare(a.startedAt))[0];
  const validated = task.validatedAuthorRevision;
  const result = run?.authorResult ?? (validated && validated.runId === run?.id ? validated : undefined);
  const attempt = task.activeSteeringAttempt;
  const failure = (run && task.runId === run.id ? task.blockedReason : undefined) ?? run?.blockedReason ?? (attempt?.phase === "followup" && attempt.runId === run?.id
    ? attempt.repairReason : undefined);
  const checks = result?.checks ?? (failure?.startsWith("Mechanical checks failed") ? failure.split("\n")[0] : "") ?? "";
  const verifying = !checks && run?.id === task.runId && taskIsProcessing(task);
  return (
    <div class={`tk-retry${checks.startsWith("Mechanical checks failed") ? " is-last" : ""}`} role="note">
      <b>{verifying ? "Host verification in progress" : hostLabel(checks)}{result && ` · ${result.revision.slice(0, 7)}`}</b>
      <span>Agent sandbox blocked localhost{restriction?.[1]}. Tests that start a local server could not run there.</span>
    </div>
  );
}
