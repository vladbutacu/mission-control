import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";

const limit = 128 * 1024;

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
