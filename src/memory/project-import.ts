import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { withProjectNotes, type ProjectNotes, type ProjectStore } from "./project-store.ts";
import { digest, scanSource, type Page } from "./project-source.ts";
import { checkRegistry } from "./inventory.ts";

interface Input {
  root: string;
  destinations: readonly ProjectStore[];
  tools: readonly { name: string }[];
}

function receiptFor({ scope, deletionGeneration }: ProjectStore, page: Page, revision: number) {
  const { file, slug, digest: hash } = page;
  const id = digest(JSON.stringify([scope.project, scope.store, scope.generation, file]));
  return { scope, deletionGeneration, file, slug, digest: hash, id, revision };
}

type Receipt = ReturnType<typeof receiptFor>;
type Archive = Receipt & { rawBase64: string; updatedAt: string };

export function readProjectImport(notes: ProjectNotes, id: string): Archive | undefined {
  const value = notes.getMetadata("import:" + id);
  return value === undefined ? undefined : JSON.parse(value);
}

async function validateDestinations(root: string, destinations: readonly ProjectStore[]) {
  const paths = new Set<string>();
  const stores = new Set<string>();
  const projects = new Set<string>();
  for (const { path, scope } of destinations) {
    const target = join(await realpath(dirname(path)), basename(path));
    const delta = relative(root, target);
    const existing = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
    });
    if (
      !delta.startsWith(".." + sep) ||
      (existing && (!existing.isFile() || existing.nlink > 2)) ||
      paths.has(target) ||
      stores.has(scope.store) ||
      projects.has(scope.project)
    ) {
      throw Error("Overlapping project destination");
    }
    paths.add(target);
    stores.add(scope.store);
    projects.add(scope.project);
  }
  return [...projects];
}

export function importedNotes(notes: ProjectNotes, now: number) {
  const rows = notes.list(now);
  return new Map(rows.map(row => {
    if (row.assertion.aliases.length !== 1) throw Error("Unexpected import aliases");
    return [row.assertion.aliases[0]!, row];
  }));
}

function reconcile(notes: ProjectNotes, store: ProjectStore, pages: Page[]) {
  const receipts = pages.map((page, i) => receiptFor(store, page, i + 1));
  const manifest = notes.getMetadata("project-import");
  const fresh = manifest === undefined;
  if (
    fresh ? notes.revision !== 0 : notes.revision !== pages.length || !isDeepStrictEqual(JSON.parse(manifest), receipts)
  ) {
    throw Error("Project import snapshot changed");
  }
  const now = Date.now();
  const entries = pages.map((page, index) => {
    const receipt = receipts[index]!;
    const { id, scope } = receipt;
    const archive = { ...receipt, rawBase64: page.rawBase64, updatedAt: page.updatedAt };
    const event = {
      requestId: digest(JSON.stringify([id, receipt.digest])),
      subject: id,
      scope,
      from: 0,
      until: null,
      expectedRevision: index,
      assertion: page.assertion,
    };
    return { event, archive };
  });
  if (fresh) notes.initialize(entries.map(entry => entry.event), now);
  const rows = importedNotes(notes, now);
  for (const { event, archive } of entries) {
    const { id, revision, slug } = archive;
    if (fresh) notes.setMetadata("import:" + id, JSON.stringify(archive));
    const row = rows.get(slug);
    if (
      !row ||
      !isDeepStrictEqual(row, { ...event, revision, learnedAt: row.learnedAt }) ||
      !isDeepStrictEqual(readProjectImport(notes, id), archive)
    )
      throw Error("Project import record changed");
  }
  if (fresh) notes.setMetadata("project-import", JSON.stringify(receipts));
  return { fresh, receipts };
}

export async function importProjectMemory(input: Input) {
  const source = input.root;
  const tools = input.tools.map(({ name }) => ({ name }));
  const destinations = input.destinations.map((store) => ({
    ...store,
    scope: { ...store.scope },
    key: Buffer.from(store.key),
  }));
  const root = await realpath(source);
  const projects = await validateDestinations(root, destinations);
  const scan = () => scanSource(source, tools, projects);
  const snapshot = await scan();
  const receipts: Receipt[] = [];
  let imported = 0;
  let rebuilt = 0;
  for (const [index, store] of destinations.entries()) {
    const { pages, evidence } = snapshot.scopes[index]!;
    const result = await withProjectNotes(store, async (notes) => {
      // The store removes its authenticated staging link before entering this transaction.
      if ((await lstat(store.path)).nlink !== 1) throw Error("Unexpected project store link");
      const result = reconcile(notes, store, pages);
      notes.setMetadata("project-evidence", JSON.stringify(evidence));
      const project = store.scope.project;
      const current = await scanSource(source, tools, [project], snapshot.registry);
      const blocked = snapshot.blocked.filter(({ file }) =>
        !file.startsWith("data/state/projects/") || file.startsWith(`data/state/projects/${project}/`));
      if (!isDeepStrictEqual(current, { registry: snapshot.registry, blocked, scopes: [snapshot.scopes[index]] })) {
        throw Error("Project source changed during import");
      }
      await checkRegistry(source, snapshot.registry.version);
      return result;
    });
    receipts.push(...result.receipts);
    if (result.fresh) imported += pages.length;
    rebuilt += evidence.length;
  }
  if (!isDeepStrictEqual(await scan(), snapshot)) throw Error("Project source changed during import");
  await checkRegistry(source, snapshot.registry.version);
  return { imported, unchanged: receipts.length - imported, blocked: snapshot.blocked, receipts, rebuilt };
}
