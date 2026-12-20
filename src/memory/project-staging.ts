import { copyFile, mkdir, readFile, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { generationFile, type ProjectGeneration } from "../core/bootstrap/project-generation.ts";
import { safeRootPath } from "../core/infra/fs.ts";
import type { ProjectRecord } from "../core/projects/registry.ts";
import { TOOL_DEFS } from "../mcp/tool-registry.ts";
import { refreshProjectEvidence } from "./project-evidence.ts";
import { inspectFile, newProjectStore, projectFiles, readEnrollment, saveIdentity } from "./project-identity.ts";
import { importedNotes, importProjectMemory, readProjectImport } from "./project-import.ts";
import { digest, scanSource } from "./project-source.ts";
import { bindRestoredNotes, verifyPreparedNotes, withProjectNotes } from "./project-store.ts";

async function registry(root: string) {
  const file = safeRootPath(root, "data/state/projects.json");
  const raw = await readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return Buffer.from("[]");
  });
  const projects: ProjectRecord[] = JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(raw));
  if (!Array.isArray(projects) || projects.some(p => !p || typeof p.id !== "string" ||
      !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(p.id) || !["active", "paused"].includes(p.status) ||
      typeof p.createdAt !== "string" || !Number.isFinite(Date.parse(p.createdAt))) ||
      new Set(projects.map(p => p.id)).size !== projects.length) throw Error("Invalid project enrollment.");
  return { projects, hash: digest(raw) };
}

async function refuseMixedInstallation(root: string) {
  const recover = "An existing project store requires recovery.";
  for (const name of ["project-access", "project-history"]) {
    const folder = safeRootPath(root, "data/" + name);
    if (await inspectFile(folder) && (await readdir(folder)).length) throw Error(recover);
  }
  const projects = safeRootPath(root, "data/state/projects");
  if (!(await inspectFile(projects))) return;
  for (const folder of await readdir(projects, { withFileTypes: true })) {
    if (folder.isDirectory() && (await readdir(join(projects, folder.name))).some(file => /^notes\.db(?:$|[.-])/.test(file))) {
      throw Error(recover);
    }
  }
}

export async function inspectUpgrade(root: string) {
  const { projects, hash } = await registry(root);
  const snapshot = await scanSource(root, TOOL_DEFS, projects.map(p => p.id));
  if (hash !== snapshot.registry.hash) throw Error("Project enrollment changed during preview.");
  if (snapshot.blocked.length) {
    const details = snapshot.blocked.map(({ file, reason, detail }) => JSON.stringify(file) + " " + (detail ?? reason));
    throw Error(`Resolve ${details.length} unassigned or invalid files before upgrading.\n${details.join("\n")}`);
  }
  const previous = generationFile(root);
  if (!(await inspectFile(previous))?.isDirectory() || (await readdir(previous)).length) {
    throw Error("The earlier installation needs an empty unassigned notes folder.");
  }
  await refuseMixedInstallation(root);
  const sources = snapshot.scopes.map(({ project, pages, evidence }) => ({
    project, evidence: digest(JSON.stringify(evidence)),
    pages: pages.map(({ slug, file, digest }) => ({ slug, file, digest }))
  }));
  const plan = { registry: hash, sources };
  return { projects, plan, approval: approvalFor(root, plan), notes: sources.reduce((n, p) => n + p.pages.length, 0) };
}

type Preview = Awaited<ReturnType<typeof inspectUpgrade>>;
interface Plan {
  registry: string;
  sources: {
    project: string;
    evidence: string;
    pages: { slug: string; file: string; digest: string }[];
  }[];
}

function approvalFor(root: string, plan: Plan) {
  return digest(JSON.stringify(["project-notes-v1", root, plan]));
}

export function stagingPath(root: string, marker: ProjectGeneration) {
  return join(dirname(root), ".mission-control-notes-" + marker.id);
}

export async function stageUpgrade(root: string, stage: string, preview: Preview) {
  const scratch = join(stage, "import");
  const ready = join(stage, "ready");
  await mkdir(scratch, { mode: 0o700 });
  await mkdir(ready, { mode: 0o700 });
  const destinations = preview.projects.map(project => {
    const store = newProjectStore(root, project);
    return { ...store, scope: { ...store.scope, generation: 2 }, path: join(scratch, project.id + ".db"), create: true };
  });
  const result = await importProjectMemory({ root, destinations, tools: TOOL_DEFS });
  if (result.blocked.length || result.imported !== preview.notes || result.unchanged) {
    throw Error("The staged project note count changed.");
  }
  for (const [index, project] of preview.projects.entries()) {
    const store = destinations[index]!;
    const files = projectFiles(ready, project.id);
    const target = projectFiles(root, project.id);
    await mkdir(dirname(files.database), { recursive: true, mode: 0o700 });
    await copyFile(store.path, files.database);
    const version = await bindRestoredNotes(files.database, store, target.database);
    await saveIdentity(files.identity, project, store, version);
  }
  await rm(scratch, { recursive: true });
}

export async function verifyPreparedUpgrade(root: string, stage: string, preview: Preview) {
  const plan = JSON.parse(await readFile(join(stage, "plan.json"), "utf8"));
  if (!isDeepStrictEqual(plan, preview.plan)) throw Error("The project upgrade plan changed.");
  for (const project of preview.projects) {
    const bound = await readEnrollment(join(stage, "ready"), project);
    if (!bound?.version || bound.store.scope.generation !== 2 || bound.store.deletionGeneration !== 0) {
      throw Error("Incomplete project staging.");
    }
    await verifyPreparedNotes(bound.store, projectFiles(root, project.id).database, bound.version);
  }
}

async function placeOnce(from: string, to: string) {
  const pending = await inspectFile(from);
  const published = await inspectFile(to);
  if (!!pending === !!published) throw Error("Project transition files are missing or duplicated.");
  if (!pending) return;
  await mkdir(dirname(to), { recursive: true, mode: 0o700 });
  await rename(from, to);
}

async function verifyOriginals(folder: string, source: Plan["sources"][number]) {
  const expected = new Set(source.pages.map(p => "pages/" + p.slug + ".md"));
  const files = await inspectFile(folder) ? await readdir(folder, { recursive: true, withFileTypes: true }) : [];
  for (const file of files) {
    if (file.isDirectory()) continue;
    if (!file.isFile() || !expected.delete(relative(folder, join(file.parentPath, file.name)))) {
      throw Error("Unexpected project file during recovery.");
    }
  }
  if (expected.size) throw Error("Missing originals during project recovery.");
}

async function publishProject(root: string, history: string, project: ProjectRecord, source: Plan["sources"][number]) {
  const files = projectFiles(root, project.id);
  const staged = projectFiles(join(history, "ready"), project.id);
  const old = dirname(files.source);
  const archived = join(history, project.id, "memory");
  if (await inspectFile(old) || await inspectFile(archived)) await placeOnce(old, archived);
  await verifyOriginals(archived, source);
  await placeOnce(staged.database, files.database);
  await placeOnce(staged.identity, files.identity);
  const bound = await readEnrollment(root, project);
  if (!bound || bound.store.scope.generation !== 2 || bound.store.deletionGeneration !== 0 ||
      await inspectFile(files.pending)) throw Error("Project enrollment changed during recovery.");
  await withProjectNotes(bound.store, async notes => {
    const now = Date.now();
    const rows = importedNotes(notes, now);
    if (bound.version !== notes.version || rows.size !== source.pages.length ||
        notes.revision !== source.pages.length) throw Error("Unexpected project version.");
    for (const entry of source.pages) {
      const row = rows.get(entry.slug);
      const original = await readFile(join(archived, "pages", entry.slug + ".md"));
      const receipt = row && readProjectImport(notes, row.subject);
      if (!row || !receipt || !isDeepStrictEqual(receipt.scope, bound.store.scope) ||
          receipt.file !== entry.file || receipt.digest !== entry.digest || digest(original) !== entry.digest ||
          receipt.rawBase64 !== original.toString("base64") || receipt.revision !== row.revision ||
          receipt.id !== row.subject || receipt.slug !== entry.slug) {
        throw Error("Project note reconciliation failed.");
      }
    }
    await refreshProjectEvidence(root, project.id, notes);
  });
}

export async function publishUpgrade(root: string, marker: ProjectGeneration, afterProject: () => Promise<void>) {
  const history = safeRootPath(root, "data/project-history/" + marker.id);
  await placeOnce(stagingPath(root, marker), history);
  if (await realpath(history) !== history) throw Error("Unexpected project history location.");
  const plan: Plan = JSON.parse(await readFile(join(history, "plan.json"), "utf8"));
  const current = await registry(root);
  if (approvalFor(root, plan) !== marker.approval || current.hash !== plan.registry ||
      plan.sources.length !== current.projects.length) throw Error("The approved project upgrade changed.");
  for (const [index, project] of current.projects.entries()) {
    const source = plan.sources[index]!;
    if (source.project !== project.id) throw Error("Project ownership changed during recovery.");
    await publishProject(root, history, project, source);
    await afterProject();
  }
  if ((await registry(root)).hash !== current.hash) throw Error("Project enrollment changed during activation.");
}
