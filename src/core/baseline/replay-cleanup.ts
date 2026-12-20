import { rm } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";

export async function removeReplayRoot(root: string): Promise<void> {
  // A background write can repopulate data/state during recursive removal.
  for (let attempt = 0; ; attempt++) {
    try {
      await rm(root, { recursive: true, force: true });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOTEMPTY" || attempt >= 4) throw error;
      await delay(25 * (attempt + 1));
    }
  }
}
