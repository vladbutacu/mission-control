const projectReadTools = [
  "project_memory_read",
  "project_memory_list",
  "project_memory_search",
  "project_evidence_search"
] as const;

const actions: Record<typeof projectReadTools[number] | "project_memory_capture", string> = {
  project_memory_read: "reading a project note",
  project_memory_list: "listing project notes",
  project_memory_search: "searching project notes",
  project_evidence_search: "searching project activity",
  project_memory_capture: "saving a project note"
};

export function projectToolActivity(name?: string) {
  if (!name) return;
  const tool = name.replace(/^(?:mcp__mission-control__|mission-control[.:/])/, "");
  if (!Object.hasOwn(actions, tool)) return;
  const progress = actions[tool as keyof typeof actions];
  return { progress, title: progress[0]!.toUpperCase() + progress.slice(1), read: projectReadTools.some(key => key === tool) };
}
