// In-process checks for the corrupt-record rule in docs/specs/fs-protocol.md (names, warning, readers).
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { readJsonFile, readJsonFileLocked, updateJsonFile } from "../src/core/infra/fs.ts";

describe("corrupt record handling", () => {
  let root: string;
  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), "mc-fs-corrupt-"));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true });
  });

  const asides = async (): Promise<string[]> => (await readdir(root)).filter((name) => name.includes(".corrupt-"));

  it("gives two records moved in the same millisecond different names and warns once each, naming the path", async () => {
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_000);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const file = path.join(root, "a.json");
    await writeFile(file, "{bad 1");
    await updateJsonFile(root, file, { n: 0 }, (cur) => ({ n: cur.n + 1 }));
    await writeFile(file, "{bad 2");
    await updateJsonFile(root, file, { n: 0 }, (cur) => ({ n: cur.n + 1 }));
    const names = await asides();
    expect(new Set(names).size).toBe(2);
    expect(warn).toHaveBeenCalledTimes(2);
    expect(String(warn.mock.calls[0]?.[0])).toContain(path.join(root, names[0] as string));
    const contents = await Promise.all(names.map((name) => readFile(path.join(root, name), "utf8")));
    expect(contents.sort()).toEqual(["{bad 1", "{bad 2"]);
  });

  it("does not move a record on plain or locked reads", async () => {
    const file = path.join(root, "b.json");
    await writeFile(file, "");
    expect(await readJsonFile(root, file, { x: 1 })).toEqual({ x: 1 });
    expect(await readJsonFileLocked(root, file, { x: 1 }, (cur) => cur)).toEqual({ x: 1 });
    expect(await asides()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe("");
  });

  it("throws and keeps the bytes when the move fails", async () => {
    const file = path.join(root, "c.json");
    await writeFile(file, "{bad");
    // A directory at the target of the move makes the rename fail.
    vi.spyOn(Date, "now").mockReturnValue(1_800_000_000_001);
    const aside = `${file}.corrupt-1800000000001-${process.pid}-`;
    for (let n = 0; n < 50; n++) await mkdir(`${aside}${n}`);
    await expect(updateJsonFile(root, file, { n: 0 }, (cur) => cur)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("{bad");
  });
});
