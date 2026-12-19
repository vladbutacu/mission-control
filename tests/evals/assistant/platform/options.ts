import { connectWithToken } from "../../../../src/connectors/connections.ts";
import { fetchGithubAccount } from "../../../../src/connectors/providers/github.ts";
import { saveConnection } from "../../../../src/connectors/store.ts";
import { MemoryConnectorVault } from "../../../../src/connectors/vault/memory.ts";
import { asConnectorProviderId } from "../../../../src/server/routes/helpers.ts";

export type Option = "dispatch" | "connectors" | "ownership";

export function scope(root: string) {
  return { root, vault: new MemoryConnectorVault() };
}

export async function enroll(option: Option, owner: ReturnType<typeof scope>, subject: string, fetchImpl: typeof fetch) {
  const { root, vault } = owner;
  if (option === "dispatch") {
    return connectWithToken(root, "github", subject, { vault, fetchImpl });
  }
  const { accountLabel } = await fetchGithubAccount(subject, fetchImpl);
  const id = crypto.randomUUID();
  await vault.set(id, { accessToken: subject });
  return saveConnection(root, { id, accountLabel, status: "connected", authMethod: "token",
    providerId: "github", connectedAt: new Date().toISOString(), config: {} });
}

export async function query(
  option: Option, requested: string, mapped: string, vault: MemoryConnectorVault, fetchImpl: typeof fetch
) {
  const catalog = new Map([["calendar", "https://calendar.invalid/events"]]);
  if (option === "dispatch") asConnectorProviderId(requested);
  const endpoint = catalog.get(requested);
  if (!endpoint || requested !== mapped) throw new Error("Unknown connector mapping");
  const credential = await vault.get(requested);
  if (!credential) throw new Error("No grant");
  const response = await fetchImpl(endpoint, { headers: { Authorization: credential.accessToken } });
  if (!response.ok) throw new Error("Query failed");
  return response.json();
}
