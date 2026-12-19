import { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import fs, { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readProjectGeneration } from "../src/core/bootstrap/project-generation.ts";
import { ensureHarnessRepository } from "../src/core/bootstrap/repository.ts";
import { previewUpgrade, switchProjectMemory } from "../src/memory/project-cutover.ts";
import { getMemoryPage, listMemoryPages } from "../src/memory/store.ts";
import { runMemoryCommand } from "../src/server/memory-cli.ts";
import { original, previousInstallation } from "./helpers/memory-cutover.ts";

let base: string, root: string, approval: string;
let fixture: Awaited<ReturnType<typeof previousInstallation>>;

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), "project-recovery-"));
  root = join(base, "origin");
  fixture = await previousInstallation(root);
  approval = (await previewUpgrade(root)).approval;
});
afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
  return rm(base, { recursive: true, force: true });
});

async function assertOriginal() {
  expect(await readProjectGeneration(root)).toBeUndefined();
  expect(await readFile(fixture.page)).toEqual(fixture.bytes);
  expect(await readFile(fixture.external, "utf8")).toEqual(fixture.config);
  await expect(mkdir(join(root, "data/memory/pages"), { recursive: true })).resolves.toBeUndefined();
  expect(await readdir(base)).toEqual(["origin"]);
}

async function changePreparedKey() {
  const stage = (await readdir(base)).find(folder => folder.startsWith(".mission-control-notes-"))!;
  const file = join(base, stage, "ready/data/project-access/alpha.json");
  const saved = JSON.parse(await readFile(file, "utf8"));
  await writeFile(file, JSON.stringify({ ...saved, key: "00".repeat(32) }));
}

it("keeps the previous writer usable when a staged key does not match", async () => {
  await expect(switchProjectMemory(root, approval, async point => {
    if (point === "staged") await changePreparedKey();
  })).rejects.toThrow();
  await assertOriginal();
});

function interrupt(point: string) {
  const worker = fileURLToPath(new URL("./helpers/memory-cutover-worker.ts", import.meta.url));
  const child = spawnSync(process.execPath, ["--import", "tsx", worker, root, approval, point], { encoding: "utf8" });
  expect(child.status, child.stderr).toBe(72);
}

it.each(["drained", "staged"])("can cancel a dead process at %s before the switch", async point => {
  interrupt(point);
  await runMemoryCommand(["upgrade", "--cancel"], root);
  await assertOriginal();
});

it.each(["switching", "published", "active"])("recovers forward exactly once at %s", async point => {
  interrupt(point);
  expect(await readFile(fixture.external, "utf8")).toEqual(fixture.config);
  await expect(mkdir(join(root, "data/memory/pages"), { recursive: true })).rejects.toMatchObject({ code: "EEXIST" });
  await expect(runMemoryCommand(["upgrade", "--cancel"], root)).rejects.toThrow("forward");
  if (point !== "active") {
    await expect(ensureHarnessRepository(root)).rejects.toThrow("memory upgrade");
    expect(await runMemoryCommand(["upgrade"], root)).toContain(approval);
  }
  await runMemoryCommand(["upgrade", "--confirm", approval], root);
  await ensureHarnessRepository(root);
  expect(await getMemoryPage(root, "alpha", original.slug)).toMatchObject(original);
  for (const id of ["alpha", "beta"]) {
    expect((await listMemoryPages(root, id)).map(note => note.revision)).toEqual([1]);
  }
  expect(await readdir(base)).toEqual(["origin"]);
});

function exhaustDiskAt(fragment: string) {
  const write = fs.writeFile;
  const mock = vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
    if (String(file).includes(fragment)) {
      mock.mockRestore();
      syncBuiltinESMExports();
      await write(file, "{", options);
      throw Object.assign(Error("No free space."), { code: "ENOSPC" });
    }
    await write(file, data, options);
  });
  syncBuiltinESMExports();
}

it("discards a partial staging record on disk full before the switch", async () => {
  exhaustDiskAt("/plan.json");
  await expect(switchProjectMemory(root, approval)).rejects.toMatchObject({ code: "ENOSPC" });
  await assertOriginal();
  expect((await previewUpgrade(root)).approval).toEqual(approval);
});

it("recovers forward when disk full interrupts publication of the active generation", async () => {
  exhaustDiskAt("/data/memory/pages.");
  await expect(switchProjectMemory(root, approval)).rejects.toMatchObject({ code: "ENOSPC" });
  expect((await readProjectGeneration(root))?.state).toBe("switching");
  await expect(ensureHarnessRepository(root)).rejects.toThrow("memory upgrade");
  await switchProjectMemory(root, approval);
  expect(await getMemoryPage(root, "alpha", original.slug)).toMatchObject(original);
});

it("leaves no stage behind if disk full prevents recording ownership", async () => {
  const link = fs.link;
  const mock = vi.spyOn(fs, "link").mockImplementation(async (source, dest) => {
    if (String(dest).endsWith("/owner")) {
      mock.mockRestore();
      syncBuiltinESMExports();
      throw Object.assign(Error("No free space."), { code: "ENOSPC" });
    }
    await link(source, dest);
  });
  syncBuiltinESMExports();
  await expect(switchProjectMemory(root, approval)).rejects.toMatchObject({ code: "ENOSPC" });
  await assertOriginal();
  expect((await previewUpgrade(root)).approval).toEqual(approval);
});

it("retries cleanup when a temporary filesystem error interrupted cancellation", async () => {
  interrupt("staged");
  const stage = join(base, (await readdir(base)).find(folder => folder.startsWith(".mission-control-notes-"))!);
  const blocked = join(stage, "ready/data/project-access");
  await fs.chmod(blocked, 0o500);
  try {
    await expect(runMemoryCommand(["upgrade", "--cancel"], root)).rejects.toMatchObject({ code: "EACCES" });
  } finally {
    await fs.chmod(blocked, 0o700);
  }
  await runMemoryCommand(["upgrade", "--cancel"], root);
  await assertOriginal();
});

it("points to the approved recovery command if the process exited after activation but before release", async () => {
  interrupt("active");
  const status = await runMemoryCommand(["upgrade"], root);
  expect(status).toContain("--confirm " + approval);
  await runMemoryCommand(["upgrade", "--confirm", approval], root);
  expect(await runMemoryCommand(["upgrade"], root)).not.toContain("--confirm");
  expect(await getMemoryPage(root, "alpha", original.slug)).toMatchObject(original);
});

it("preserves an unrecognized nonempty staging folder on cancellation", async () => {
  interrupt("staged");
  const stage = join(base, (await readdir(base)).find(folder => folder.startsWith(".mission-control-notes-"))!);
  await rm(join(stage, "owner"));
  await writeFile(join(stage, "unrelated"), "keep");
  await expect(runMemoryCommand(["upgrade", "--cancel"], root)).rejects.toThrow();
  expect(await readFile(join(stage, "unrelated"), "utf8")).toEqual("keep");
  expect(await readFile(fixture.page)).toEqual(fixture.bytes);
});
