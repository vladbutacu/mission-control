import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { ensureDir, writeFileIfMissing } from "../infra/fs.ts";
import { DEFAULT_KERNEL_FILES } from "./defaults/kernel.ts";
import { runtimeAssetBackupDir } from "./runtime-assets/actions.ts";
import { withRuntimeAssetMutationLock } from "./runtime-assets/mutation-lock.ts";

// Hash the installed v0.23.0 seeds, which differ from the Markdown in kernel/.
const releasedSeeds: Record<string, string> = {
  "operating-principles.md": "0f09d5a5090b2dce9f7d0cafe2775151f34042f5afc5d8fe8f16b54f8804e7f7",
  "autonomy-policy.md": "2ba1a5a8adb905ecb07c7bee206c2468f99c9354eb62fb7c8a84a6772e6da527",
  "workflow-policy.md": "f708884aeab3f831a010f011b66cd905e8b0d29526de36c24724a2a6c6f94136",
  "memory-policy.md": "ec2d150823ba0464e2bfca7ba8dc08219c7bbeb42fc189ad6ca5a339d114bfe6"
};

export function ensureProjectDefaults(root: string) {
  return withRuntimeAssetMutationLock(root, async () => {
    for (const [name, content] of Object.entries(DEFAULT_KERNEL_FILES)) {
      const file = path.join(root, "kernel", name);
      await writeFileIfMissing(root, file, content);
      const info = await lstat(file);
      if (!info.isFile() || !Object.hasOwn(releasedSeeds, name)) continue;
      const before = await readFile(file);
      if (createHash("sha256").update(before).digest("hex") !== releasedSeeds[name]) continue;

      const dir = path.join(runtimeAssetBackupDir(root), "kernel", name);
      await ensureDir(root, dir);
      const id = randomUUID();
      const temp = file + "." + id + ".tmp";
      try {
        await writeFile(temp, content, { flag: "wx", mode: info.mode });
        await writeFile(path.join(dir, id + ".bak"), before, { flag: "wx", mode: 0o600 });
        if ((await readFile(file)).equals(before)) await rename(temp, file);
      } finally {
        await rm(temp, { force: true });
      }
    }
  });
}
