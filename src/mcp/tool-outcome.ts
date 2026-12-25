import { isReadTool } from "./read-tools.ts";

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? value as Record<string, unknown> : {};
}

export function missionTool(value: unknown): string | undefined {
  if (typeof value !== "string") return;
  if (isReadTool(value) || ["tech_debt_capture", "define_project_job", "project_memory_capture",
    "propose_rule", "propose_hook", "propose_skill"].includes(value)) return value;
  return /^(?:mcp__mission[-_]control__|mission[-_]control[.:/_])([a-z_]+)$/.exec(value)?.[1];
}

function rejectedTool(event: Record<string, unknown>) {
  const item = record(event["item"]);
  if (event["type"] === "item.completed" && item["server"] === "mission-control" &&
    (item["error"] || item["status"] === "failed" || record(item["result"])["isError"] === true)) {
    return typeof item["tool"] === "string" ? item["tool"] : "unknown";
  }
  const denials = event["permission_denials"];
  if (Array.isArray(denials)) {
    for (const denial of denials) {
      const tool = missionTool(record(denial)["tool_name"]);
      if (tool) return tool;
    }
  }
  const part = record(event["part"]);
  if (record(part["state"])["status"] === "error") return missionTool(part["tool"]);
  if (event["type"] === "tool_result" && event["is_error"] === true) {
    return missionTool(event["name"]);
  }
  return;
}

export function failedMissionTool(log: string): string | undefined {
  for (const line of log.split("\n")) {
    if (!line.startsWith("{")) continue;
    try {
      const name = rejectedTool(record(JSON.parse(line)));
      if (name) return `Mission Control tool failed or was denied: ${name}.`;
    } catch {
      // Providers can mix diagnostics with JSON events.
    }
  }
  return;
}
