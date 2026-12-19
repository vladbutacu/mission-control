import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isUtf8 } from "node:buffer";
import { label, normalize, requireValid } from "./engine.ts";
import { inventoryEngineeringMemory } from "./inventory.ts";
import { collectEvidence } from "./project-evidence.ts";

export function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

// The live page reader bootstraps the repository and supplies defaults for broken headers.
function parsePage(file: string, project: string, bytes: Buffer) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(bytes.toString("utf8"));
  if (!match?.[1]) throw Error("Missing page header");
  const fields = new Map<string, string>();
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    const key = line.slice(0, colon).trim();
    requireValid(colon > 0 && !fields.has(key));
    fields.set(key, line.slice(colon + 1).trim());
  }
  const slug = fields.get("slug") ?? "";
  const type = fields.get("type") ?? "";
  const title = fields.get("title") ?? "";
  const updatedAt = fields.get("updated_at") ?? "";
  const tags = JSON.parse(fields.get("tags") ?? "[]");
  requireValid(
    [file, slug, type, title].every(label) &&
      Number.isFinite(Date.parse(updatedAt)) &&
      Array.isArray(tags) &&
      tags.every(label),
  );
  const body = bytes.toString("utf8").slice(match[0].length).trim();
  return {
    file,
    project,
    slug,
    digest: digest(bytes),
    updatedAt,
    rawBase64: bytes.toString("base64"),
    assertion: { title, type, body, tags, aliases: [slug], provenance: file },
  };
}

export type Page = ReturnType<typeof parsePage>;

export async function scanSource(root: string, tools: readonly { name: string }[], projects: string[]) {
  const { entries } = await inventoryEngineeringMemory(root, tools, "migration");
  const registry = await readFile(join(root, "data/state/projects.json")).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return Buffer.from("[]");
  });
  const owners = new Set(
    JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(registry)).map((row: { id: string }) => row.id),
  );
  const blocked: { file: string; reason: string }[] = [];
  const aliases = new Map<string, Page[]>();
  for (const { file, owner, action } of entries) {
    if (action === "quarantine") blocked.push({ file, reason: "quarantine" });
    if (action !== "stage" || !owner) continue;
    if (!projects.includes(owner)) {
      blocked.push({ file, reason: "missing destination" });
      continue;
    }
    const bytes = await readFile(join(root, file));
    if (!isUtf8(bytes)) {
      blocked.push({ file, reason: "invalid encoding" });
      continue;
    }
    try {
      const page = parsePage(file, owner, bytes);
      const key = JSON.stringify([owner, normalize(page.slug)]);
      const group = aliases.get(key) ?? [];
      group.push(page);
      aliases.set(key, group);
    } catch {
      blocked.push({ file, reason: "malformed page" });
    }
  }
  const pages: Page[] = [];
  for (const group of aliases.values()) {
    for (const page of group) {
      if (group.length > 1) blocked.push({ file: page.file, reason: "duplicate slug" });
      else if (page.file !== `data/state/projects/${page.project}/memory/pages/${page.slug}.md`) {
        blocked.push({ file: page.file, reason: "slug mismatch" });
      } else pages.push(page);
    }
  }
  const scopes = await Promise.all(
    projects.map(async (project) => {
      if (!owners.has(project)) throw Error("Unknown project destination");
      return {
        project,
        evidence: await collectEvidence(root, project),
        pages: pages.filter((page) => page.project === project),
      };
    }),
  );
  return { scopes, blocked, registry: digest(registry) };
}
