import { constants } from "node:fs";
import { link, lstat, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { containedPath } from "../../core/paths/contained.ts";

const limit = 128 * 1024;
const functions = [
  ["list_files", "List files in a workspace directory. Use an empty path for its root."],
  ["read_file", "Read a workspace text file."],
  ["write_file", "Create or replace a workspace text file in an existing directory."]
] as const;

export function workspaceTools(writable: boolean) {
  return [
    {
      type: "namespace",
      name: "workspace",
      description: "Files in the current ticket workspace.",
      tools: functions
        .filter(([name]) => writable || name !== "write_file")
        .map(([name, description]) => ({
          type: "function",
          name,
          description,
          strict: true,
          parameters: {
            type: "object",
            properties: {
              path: { type: "string" },
              ...(name === "write_file" ? { content: { type: "string" } } : {})
            },
            required: name === "write_file" ? ["path", "content"] : ["path"],
            additionalProperties: false
          }
        }))
    }
  ];
}

export async function smallText(file: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size > limit)
      throw new Error("Choose a small regular text file.");
    const buffer = Buffer.alloc(limit + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > limit) throw new Error("File exceeds the text limit.");
    const text = new TextDecoder("utf-8", { fatal: true }).decode(buffer.subarray(0, bytesRead));
    if (text.includes("\0")) throw new Error("Choose a text file.");
    return { text, hash: createHash("sha256").update(buffer.subarray(0, bytesRead)).digest("hex") };
  } finally {
    await handle.close();
  }
}

export async function workspaceCall(
  cwd: string,
  name: string,
  args: Record<string, unknown>,
  writable: boolean,
  versions: Map<string, string>,
  signal: AbortSignal,
  beforeWrite?: () => Promise<void>
) {
  const relative = args["path"];
  if (
    typeof relative !== "string" ||
    path.isAbsolute(relative) ||
    relative.includes("\\") ||
    relative.split("/").some((part) => part.startsWith(".") || part === "node_modules")
  )
    throw new Error("Choose a visible path inside the ticket workspace.");
  const root = await realpath(cwd);
  const target = containedPath(root, relative);
  if (!target || (!relative && name !== "list_files")) throw new Error("Path outside the ticket workspace.");
  const parent = name === "list_files" ? target : path.dirname(target);
  if ((await realpath(parent)) !== parent) throw new Error("Symlinked directories are unavailable.");
  if (name === "list_files") {
    const entries = await readdir(target, { withFileTypes: true });
    return entries
      .filter((e) => (e.isFile() || e.isDirectory()) && !e.name.startsWith(".") && e.name !== "node_modules")
      .slice(0, 500)
      .map((e) => e.name + (e.isDirectory() ? "/" : ""))
      .join("\n");
  }
  if (name === "read_file") {
    const file = await smallText(target);
    versions.set(target, file.hash);
    return file.text;
  }
  if (name !== "write_file" || !writable) throw new Error("This turn does not permit that workspace action.");
  const content = args["content"];
  if (typeof content !== "string" || Buffer.byteLength(content) > limit || content.includes("\0"))
    throw new Error("Invalid text for workspace edit.");
  const info = await lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== "ENOENT") throw err;
    return undefined;
  });
  if (info && (!info.isFile() || info.nlink !== 1)) throw new Error("Choose a regular workspace file.");
  await beforeWrite?.();
  signal.throwIfAborted();
  const temporary = path.join(parent, ".mc-edit-" + randomUUID());
  const handle = await open(temporary, "wx", info ? info.mode & 0o777 : 0o644);
  try {
    try {
      await handle.writeFile(content);
    } finally {
      await handle.close();
    }
    await beforeWrite?.();
    if (info) {
      if (!versions.has(target) || versions.get(target) !== (await smallText(target)).hash)
        throw new Error("Read the current file before editing it.");
      signal.throwIfAborted();
      await rename(temporary, target);
    } else {
      signal.throwIfAborted();
      await link(temporary, target);
    }
    versions.set(target, createHash("sha256").update(content).digest("hex"));
  } finally {
    await rm(temporary, { force: true });
  }
  return "Saved " + relative;
}
