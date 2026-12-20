import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isUtf8 } from "node:buffer";
import { nonBlank, normalize } from "./engine.ts";
import { inventory, type RegistrySnapshot } from "./inventory.ts";
import { evidenceReader } from "./project-evidence.ts";

export function digest(value: string | Buffer) {
  return createHash("sha256").update(value).digest("hex");
}

const headerKeys = new Set(["slug", "type", "title", "tags", "updated_at"]);
function parsePage(file: string, project: string, bytes: Buffer) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(bytes.toString("utf8"));
  if (!match?.[1]) throw Error("missing page header");
  const fields = new Map<string, string>();
  let previous = "";
  for (const line of match[1].split(/\r?\n/)) {
    const colon = line.indexOf(":");
    const key = colon > 0 ? line.slice(0, colon).trim() : "";
    // The Markdown writer interpolated type and title without escaping newlines.
    if (!headerKeys.has(key) && (previous === "type" || previous === "title")) {
      fields.set(previous, fields.get(previous) + "\n" + line);
      continue;
    }
    if (!key || fields.has(key)) throw Error("invalid or duplicate header field");
    fields.set(key, line.slice(colon + 1).trim());
    previous = key;
  }
  const slug = (fields.get("slug") ?? "").replace(/\/{2,}/g, "/");
  const type = fields.get("type") ?? "";
  const title = fields.has("title") ? fields.get("title") || slug : "";
  const updatedAt = fields.get("updated_at") ?? "";
  for (const [name, value] of Object.entries({ slug, type, title })) {
    if (!nonBlank(value)) throw Error("missing " + name);
  }
  if (!Number.isFinite(Date.parse(updatedAt))) throw Error("invalid updated_at");
  let rawTags: unknown;
  try {
    rawTags = JSON.parse(fields.get("tags") ?? "[]");
  } catch {
    throw Error("invalid tags JSON");
  }
  if (!Array.isArray(rawTags) || !rawTags.every(tag => typeof tag === "string")) throw Error("invalid tags");
  const tags = rawTags.filter(nonBlank);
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

export async function scanSource(root: string, tools: readonly { name: string }[], projects: string[], pinned?: RegistrySnapshot) {
  const { report: { entries }, registry } = await inventory(root, tools, "migration",
    pinned ? { project: projects[0]!, registry: pinned } : undefined);
  const blocked: { file: string; reason: string; detail?: string }[] = [];
  const aliases = new Map<string, Page[]>();
  const pages = new Map(projects.map(id => [id, [] as Page[]]));
  for (const { file, owner, action } of entries) {
    if (action === "quarantine") blocked.push({ file, reason: "quarantine" });
    if (action !== "stage" || !owner) continue;
    if (!pages.has(owner)) {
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
    } catch (error) {
      blocked.push({ file, reason: "malformed page", detail: (error as Error).message });
    }
  }
  for (const group of aliases.values()) {
    for (const page of group) {
      if (group.length > 1) blocked.push({ file: page.file, reason: "duplicate slug" });
      else if (page.file !== `data/state/projects/${page.project}/memory/pages/${page.slug}.md`) {
        blocked.push({ file: page.file, reason: "slug mismatch" });
      } else pages.get(page.project)!.push(page);
    }
  }
  const readEvidence = await evidenceReader(root);
  const scopes = await Promise.all(
    projects.map(async (project) => {
      if (!registry.owners.has(project)) throw Error("Unknown project destination");
      return {
        project,
        evidence: await readEvidence(project),
        pages: pages.get(project)!,
      };
    }),
  );
  return { scopes, blocked, registry };
}
