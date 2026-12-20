import type { ConnectorConnection, ConnectorProviderId } from "../core/types.ts";

const issuers = {
  github: "https://api.github.com",
  gitlab: "https://gitlab.com",
  clickup: "https://api.clickup.com"
};

export function knownProvider(provider: ConnectorProviderId): boolean {
  return typeof provider === "string" && Object.hasOwn(issuers, provider);
}

export function validEnrollment(row: ConnectorConnection): boolean {
  const identity = row.identity;
  return knownProvider(row.providerId) && (identity === undefined ||
    (identity?.domain === "engineering" && identity.issuer === issuers[row.providerId] &&
     typeof identity.subject === "string" && !!identity.subject.trim() &&
     Number.isSafeInteger(identity.generation) && identity.generation > 0));
}

export function identityFor(provider: ConnectorProviderId, id: unknown, generation: number) {
  if (!((typeof id === "number" && Number.isSafeInteger(id) && id > 0) ||
        (typeof id === "string" && id.trim() && id === id.trim()))) {
    throw new Error("Missing provider account ID.");
  }
  return { domain: "engineering" as const, issuer: issuers[provider], subject: String(id), generation };
}

export function validateEnrollment(rows: ConnectorConnection[], row: ConnectorConnection): void {
  if (!validEnrollment(row)) throw new Error("Invalid engineering enrollment.");
  for (const other of rows) {
    if (other.id === row.id) {
      if (other.providerId !== row.providerId || (other.identity && other.identity.subject !== row.identity?.subject)) {
        throw new Error("Replacement belongs to a different account.");
      }
    } else if (other.providerId === row.providerId && other.status === "connected" && row.status === "connected") {
      if (row.identity && other.identity?.subject === row.identity.subject) throw new Error("Account already enrolled.");
      if (row.config.projectIds?.some(id => other.config.projectIds?.includes(id))) {
        throw new Error("Project already assigned to another connection.");
      }
    }
  }
}
