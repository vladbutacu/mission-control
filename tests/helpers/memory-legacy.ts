import { mkdir, readFile, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { MemoryPageInput } from "../../src/memory/store.ts";

export async function switchToLegacyLayout(root: string) {
  const marker = join(root, "data/memory/pages");
  expect(JSON.parse(await readFile(marker, "utf8"))).toMatchObject({ state: "active", approval: "0".repeat(64) });
  await unlink(marker);
  await mkdir(marker);
  await mkdir(join(root, "data/state/memory-index"), { recursive: true });
}

function fixturePath(root: string, project: string, slug: string) {
  return join(root, "data/state/projects", project, "memory/pages", slug + ".md");
}

export async function writeLegacyPage(root: string, project: string, input: MemoryPageInput) {
  const file = fixturePath(root, project, input.slug);
  await mkdir(dirname(file), { recursive: true });
  await writeFile(file, [
    "---", "slug: " + input.slug, "type: " + input.type, "title: " + input.title,
    "tags: " + JSON.stringify(input.tags ?? []), "updated_at: 2026-03-10T09:00:00.000Z",
    "---", "", input.content.trim(), ""
  ].join("\n"));
}

export async function readLegacyPage(root: string, project: string, slug: string) {
  const raw = await readFile(fixturePath(root, project, slug), "utf8");
  const [header, body] = raw.split("\n---\n");
  if (!header || !body) throw Error("Invalid page fixture");
  return { updatedAt: header.match(/^updated_at: (.+)$/m)?.[1], content: body.trim() };
}
