export const readTools = [
  "kernel_read", "list_skills", "read_skill", "list_hooks", "validate_project_job",
  "list_runs", "read_run", "list_tasks", "read_task",
  "project_memory_list", "project_memory_read", "project_memory_search", "project_evidence_search"
] as const;

export function isReadTool(name: string) {
  return readTools.some(tool => tool === name);
}
