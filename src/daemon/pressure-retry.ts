import type { HarnessTask } from "../core/types.ts";
import { isResourcePressure } from "../core/review/resource-pressure.ts";

export function pressureRetryIsWaiting(task: HarnessTask): boolean {
  const attempt = task.activeSteeringAttempt;
  return Boolean(attempt?.phase === "followup" && attempt.pressureRetryPending && isResourcePressure());
}

// Match completed commands only. Never run a command supplied in a model response.
export function unverifiedCommands(checks: string[] | undefined, log: string, expected: "passed" | "timeout"): string[] {
  if (!checks?.length) return [];
  const matched = new Set<string>();
  const failed = new Set<string>();
  for (const line of log.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const event = JSON.parse(line);
      const item = event?.item;
      if (event?.type !== "item.completed" || item?.type !== "command_execution" || typeof item.command !== "string") continue;
      const command = /^(?:\/[^ ]+\/)?(?:bash|sh|zsh) -l?c '([^']+)'$/.exec(item.command)?.[1] ?? item.command;
      const timedOut = item.status === "failed" && Number.isInteger(item.exit_code) && item.exit_code !== 0 &&
        typeof item.aggregated_output === "string" && /TimeoutError:|^Gate timed out\.$/m.test(item.aggregated_output) &&
        !/AssertionError:|SyntaxError:|TypeError:/.test(item.aggregated_output);
      const passed = item.status === "completed" && item.exit_code === 0;
      if (passed) failed.delete(command);
      else failed.add(command);
      if (expected === "timeout" ? timedOut : passed) matched.add(command);
      else matched.delete(command);
    } catch { /* Plain output and incomplete events provide no evidence. */ }
  }
  if (expected === "timeout" && [...failed].some(command => !checks.includes(command))) return checks;
  return checks.filter(check => !matched.has(check));
}
