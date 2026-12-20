import { readFile } from "node:fs/promises";
import path from "node:path";
import { withFileLock, writeJsonFile } from "../core/infra/fs.ts";
import type { ConnectorProviderId } from "../core/types.ts";
import type { ConnectorVault } from "./vault/index.ts";
import { isPublishedCredential } from "./store.ts";

async function pendingStage(file: string): Promise<string | null> {
  try {
    const id: unknown = JSON.parse(await readFile(file, "utf8"));
    if (id === null || typeof id === "string") return id;
    throw new Error("Invalid pending credential record.");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

export async function withCredentialStage<T>(
  root: string,
  provider: ConnectorProviderId,
  slot: string,
  vault: ConnectorVault,
  publish: (committed: () => void) => Promise<T>
): Promise<T> {
  const file = `data/state/connector-stage-${encodeURIComponent(provider)}.json`;
  return withFileLock(root, file, async () => {
    const pending = await pendingStage(path.join(root, file));
    if (pending && !await isPublishedCredential(root, pending)) await vault.delete(pending);
    await writeJsonFile(root, file, slot);
    let published = false;
    try {
      return await publish(() => { published = true; });
    } finally {
      try {
        if (!published) await vault.delete(slot);
        await writeJsonFile(root, file, null);
      } catch {
        // Keep the journal for recovery without masking the publication result.
      }
    }
  });
}
