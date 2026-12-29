import type { GoogleConnectors } from "../../connectors/google/index.ts";
import { randomUUID } from "node:crypto";
import { startPrivateViewer } from "../service/viewer.ts";
import { protocol, type ViewerSnapshot, type WorkerHealth } from "../service/protocol.ts";
import type { GoogleEffects } from "./google-actions.ts";
import { openChannel } from "./channel.ts";
import { loadSamConfig, type SamConfig } from "./config.ts";

export async function startSam(path: string, stateRoot?: string, google?: GoogleConnectors, effects?: GoogleEffects) {
  const sam = await prepareSam(await loadSamConfig(path), stateRoot, google, effects);
  try {
    await sam.activate();
    sam.connect();
    return sam;
  } catch (error) {
    await sam.stop();
    throw error;
  }
}

export async function prepareSam(config: SamConfig, stateRoot?: string, google?: GoogleConnectors, effects?: GoogleEffects) {
  const health: WorkerHealth = { protocol, epoch: randomUUID(), mode: "ready", coverage: "interactive", lastSuccess: null };
  const read = async (): Promise<ViewerSnapshot> => ({ health, items: [] });
  const personal = await openChannel(config, read, stateRoot, google, effects);
  let resolve!: () => void;
  const exited = new Promise<void>(done => { resolve = done; });
  try {
    const viewer = await startPrivateViewer({ read, health: async () => health, exited, subscribe: () => () => {} },
      { personal: personal.channel });
    return {
      origin: viewer.origin,
      activate: personal.activate,
      connect: personal.connect,
      detachSources: personal.detachSources,
      pairDashboard(origin: string) { viewer.pairDashboard(origin); personal.pair(origin); },
      async stop() {
        resolve();
        await Promise.all([viewer.stop(), personal.close()]);
      },
    };
  } catch (error) {
    await personal.close();
    throw error;
  }
}
