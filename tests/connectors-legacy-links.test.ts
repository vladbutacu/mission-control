import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { updateClickUpSyncState } from "../src/connectors/providers/clickup-sync-state.ts";
import { adoptLegacyIssueLinks } from "../src/connectors/legacy-issue-links.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { createTask, getTask, updateTask } from "../src/core/tasks/tasks.ts";
import { rmRoot } from "./helpers/rm-root.ts";

it("adopts only active, uniquely linked legacy imports from the expected origin", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "legacy-issue-links-"));
  try {
    await ensureHarnessRepository(root);
    const create = (url: string) => createTask(root, {
      title: "GitHub acme/repo #1: Patch", description: `Imported from GitHub issue ${url}`,
      source: "github", links: [{ label: "#1", url }]
    });
    const good = await create("https://github.com/acme/repo/issues/1");
    const duplicate = await create("https://github.com/acme/repo/issues/2");
    await create(duplicate.links[0]!.url);
    const pr = await create("https://github.com/acme/repo/pull/3");
    const spoof = await create("https://example.com/acme/repo/issues/4");
    const done = await create("https://github.com/acme/repo/issues/5");
    await updateTask(root, done.id, (task) => ({ ...task, resolution: "completed" }));
    const triggered = await createTask(root, { source: "clickup", title: "Work", description: "@omc investigate" });
    await updateClickUpSyncState(root, state => ({
      ...state, tasks: { "abc": {
        clickUpTaskId: "abc", harnessTaskId: triggered.id, listId: "123", triggerSource: "comment"
      } }
    }));
    await adoptLegacyIssueLinks(root);
    expect((await getTask(root, good.id))?.upstream).toMatchObject({ provider: "github", project: "acme/repo", id: "1" });
    expect((await getTask(root, triggered.id))?.upstream).toEqual({
      provider: "clickup", id: "abc", url: "https://app.clickup.com/t/abc"
    });
    for (const task of [duplicate, pr, spoof, done]) expect((await getTask(root, task.id))?.upstream).toBeUndefined();
  } finally {
    await rmRoot(root);
  }
});
