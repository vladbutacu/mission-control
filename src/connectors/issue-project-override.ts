import { resolveGitTopLevel, type ProjectRecord } from "../core/projects/registry.ts";
import type { ConnectorConnection, UpstreamIssue } from "../core/types.ts";
import { issueIdentity } from "./issue-links.ts";
import { conflictingAccount, issueSourceRevision, type SourceDecisions } from "./source-placement.ts";

export function checkedIssueOverride(
  connection: ConnectorConnection, issue: UpstreamIssue, decisions: SourceDecisions,
  projects: ProjectRecord[], connections: ConnectorConnection[]
): ProjectRecord | undefined {
  const override = decisions.overrides?.[issueIdentity(issue)];
  if (!override) return;
  if (override.source !== issueSourceRevision(connection, issue)) throw Error("Issue source changed. Review its individual assignment.");
  if (connection.status !== "connected" || connection.lastError || (connection.authMethod === "gh_cli" && !connection.identity)) {
    throw Error("Source account unavailable. Review its individual assignment.");
  }
  if (issue.provider === "clickup") {
    const config = connection.config.clickup;
    const lists = issue.listIds?.length ? issue.listIds : issue.listId ? [issue.listId] : [];
    if (!lists.length || lists.some(list => config?.listId !== list && !config?.subscribedListIds?.includes(list))) {
      throw Error("ClickUp list membership changed. Review the individual assignment.");
    }
  }
  const project = projects.find(p => p.id === override.projectId);
  if (!project || project.status !== "active" || resolveGitTopLevel(project.repoPath) !== project.repoPath) {
    throw Error("The individual destination is unavailable. Review the assignment.");
  }
  if (conflictingAccount(connections, connection, project.id)) throw Error("The individual destination uses a different account.");
  return project;
}
