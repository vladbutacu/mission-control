import { isDeepStrictEqual } from "node:util";
import type { ClickUpConnectionConfig } from "../../core/connector-types.ts";
import { getConnectorAccessToken } from "../../connectors/connections.ts";
import { listConnections, resolveConnection } from "../../connectors/store.ts";
import type { ConnectorVault } from "../../connectors/vault/index.ts";
import type { ClickUpRetryOptions } from "../../connectors/providers/clickup-client.ts";
import { listSubscribedClickUpListIds } from "../../connectors/providers/clickup-sync-state.ts";

export interface ClickUpSyncOptions {
  token?: string;
  vault?: ConnectorVault;
  fetchImpl?: typeof fetch;
  integrationUserId?: string;
  retry?: ClickUpRetryOptions;
}

export interface ClickUpSyncDeps extends ClickUpSyncOptions {
  connectionId: string;
  listId: string;
  token: string;
  fetchImpl: typeof fetch;
  assertCurrent: () => Promise<void>;
}

export class EnrollmentChanged extends Error {}

export async function syncOwners(root: string, options: ClickUpSyncOptions) {
  if (options.token !== undefined) {
    const owner = await resolveConnection(root, "clickup");
    return owner ? [owner.id] : [];
  }
  return (await listConnections(root))
    .filter(owner => owner.providerId === "clickup" && owner.status === "connected")
    .map(owner => owner.id);
}

function enrollment({ cachedResources: _resources, resourcesSyncedAt: _updated, ...config }: ClickUpConnectionConfig = {}) {
  return config;
}

export async function syncEnrollment(
  root: string, connectionId: string, options: ClickUpSyncOptions, visit: (deps: ClickUpSyncDeps) => Promise<void>
) {
  const owner = await resolveConnection(root, "clickup", connectionId);
  if (!owner) throw new EnrollmentChanged();
  const token = options.token ?? await getConnectorAccessToken(connectionId, {
    root, ...(options.vault ? { vault: options.vault } : {})
  });
  if (!token) throw new EnrollmentChanged();
  const lists = await listSubscribedClickUpListIds(root, connectionId);
  const assertCurrent = async () => {
    const current = await resolveConnection(root, "clickup", connectionId);
    if (!current || current.identity?.generation !== owner.identity?.generation ||
        current.credentialId !== owner.credentialId ||
        !isDeepStrictEqual(enrollment(current.config.clickup), enrollment(owner.config.clickup))) {
      throw new EnrollmentChanged();
    }
  };
  const fetchImpl: typeof fetch = async (input, init) => {
    await assertCurrent();
    return (options.fetchImpl ?? fetch)(input, init);
  };
  for (const listId of lists) {
    await visit({ ...options, token, connectionId, listId, fetchImpl, assertCurrent });
  }
}
