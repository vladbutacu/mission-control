import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ensureHarnessRepository } from "../../src/core/bootstrap/repository.ts";
import { switchToLegacyLayout, writeLegacyPage } from "./memory-legacy.ts";

export const original = {
  slug: "orchard/soil", title: "Test strips", type: "decision", tags: ["ordered"],
  content: "Store the strips on shelf B.\n\nRéserve 茶"
};

export async function previousInstallation(root: string) {
  await ensureHarnessRepository(root);
  await switchToLegacyLayout(root);
  const projects = ["alpha", "beta"].map(id => ({
    id, name: id, createdAt: "2025-03-07T08:30:00Z", updatedAt: "2025-03-07T08:30:00Z",
    repoPath: join(root, "repos", id), status: "active"
  }));
  await writeFile(join(root, "data/state/projects.json"), JSON.stringify(projects));
  await writeLegacyPage(root, "alpha", original);
  await writeLegacyPage(root, "beta", { ...original, content: "Private to the second project" });
  const external = join(root, "data/state/agent-config.json");
  const config = JSON.stringify({ external: { type: "local", command: "unrelated" } });
  await writeFile(external, config);
  const page = join(root, "data/state/projects/alpha/memory/pages/orchard/soil.md");
  return { page, bytes: await readFile(page), external, config };
}
