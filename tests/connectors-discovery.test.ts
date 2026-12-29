import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pickupLinkedIssue } from "../src/connectors/issue-discovery.ts";
import { importClickUpTasks } from "../src/connectors/providers/clickup.ts";
import { importGitlabIssues } from "../src/connectors/providers/gitlab.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { isDaemonQueueCandidate } from "../src/core/tasks/status.ts";
import { loadWorkflow } from "../src/core/workflows/index.ts";
import { createTask, listTasks, updateTask } from "../src/core/tasks/tasks.ts";
import type { CreateTaskInput } from "../src/core/types.ts";

const url = "https://app.clickup.com/t/a1";
const input = {
  source: "clickup", title: "Test", description: "Imported from ClickUp task a1",
  links: [{ label: "a1", url }], upstream: { provider: "clickup", id: "a1", url }
} satisfies CreateTaskInput;

describe("connector discovery", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(tmpdir(), "harness-discovery-"));
    await ensureHarnessRepository(root);
  });
  afterEach(async () => {
    await rm(root, { force: true, recursive: true, maxRetries: 5, retryDelay: 50 });
  });

  it("queues initial planning on pickup and leaves the implementation approval alone", async () => {
    const task = await pickupLinkedIssue(root, input);
    expect(task.approvedAt).toBeTruthy();
    expect(task.workflowRun?.currentStepId).toBe("plan");
    expect(task.workflowRun?.stepApprovals["implement"]?.status).not.toBe("approved");
    expect(isDaemonQueueCandidate(task, await loadWorkflow(root, "code-feature"))).toBe(true);
  });

  it("adopts a single legacy ticket and preserves its history after reopening", async () => {
    const { upstream: _link, ...legacyInput } = input;
    const existing = await createTask(root, legacyInput);
    const adopted = await pickupLinkedIssue(root, input);
    expect(adopted).toMatchObject({ id: existing.id, upstream: input.upstream });
    await updateTask(root, existing.id, task => ({
      ...task, resolution: "cancelled", upstream: { ...input.upstream, closedAt: new Date().toISOString() }
    }));
    expect((await pickupLinkedIssue(root, input)).id).toBe(existing.id);
    const restarted = await pickupLinkedIssue(root, input, { restartClosed: true });
    expect(restarted.id).not.toBe(existing.id);
    expect((await pickupLinkedIssue(root, input)).id).toBe(restarted.id);
    expect(await listTasks(root)).toHaveLength(2);
  });

  it("refuses ambiguous legacy links", async () => {
    const { upstream: _link, ...legacyInput } = input;
    await createTask(root, legacyInput);
    await createTask(root, legacyInput);
    await expect(pickupLinkedIssue(root, input)).rejects.toThrow("Multiple local tickets");
    expect(await listTasks(root)).toHaveLength(2);
  });

  it("keeps ClickUp native identity and excludes closed tasks", async () => {
    const tasks = await importClickUpTasks({ listId: "22", token: "token", fetchImpl: async () => Response.json({
      tasks: [{ id: "a1", name: "open", description: "Original text", tags: [{ name: "bug" }], priority: { priority: "high" } },
        { id: "a2", name: "closed", status: { type: "closed" } }]
    }) });
    expect(tasks.map(task => task.upstream)).toEqual([{ ...input.upstream, listId: "22", listIds: ["22"], description: "Original text", labels: ["bug"], priority: "high" }]);
  });

  it("discovers GitLab issues only from the selected project and preserves the project-scoped IID", async () => {
    const tasks = await importGitlabIssues({ projectId: "73", token: "token", projectsRoot: root, fetchImpl: async (target) => {
      const request = new URL(String(target));
      if (request.pathname === "/api/v4/projects") {
        return Response.json([{ id: 12, path_with_namespace: "group/a" }, { id: 73, path_with_namespace: "group/b" }]);
      }
      expect(request.pathname).toBe("/api/v4/projects/73/issues");
      return Response.json([{ iid: 18, state: "opened", title: "Bug", web_url: "https://gitlab.com/group/b/-/issues/18" },
        { iid: 19, state: "closed", title: "Closed", web_url: "https://gitlab.com/group/b/-/issues/19" }]);
    } });
    expect(tasks.map(task => task.upstream)).toEqual([{
      provider: "gitlab", project: "73", id: "18", url: "https://gitlab.com/group/b/-/issues/18"
    }]);
  });
});
