import type { AssignmentGroup } from "../../../shared/source-assignment.ts";
import { navigate } from "@ui/app/router.js";

let pending: string | undefined;
export function openSourceGroup(id: string) {
  pending = id;
  navigate("project", "~unassigned", { projectTab: "backlog" });
}
export function takeSourceGroup() {
  const id = pending;
  pending = undefined;
  return id;
}

export function sourceLabel(group: AssignmentGroup) {
  return group.provider === "clickup" ? "ClickUp list " + (group.source || "unknown")
    : group.source.replace(/^https:\/\//, "") || "Unknown repository";
}
