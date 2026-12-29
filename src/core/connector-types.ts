import type { GoogleProvider } from "../shared/google-connectors.ts";

export type ConnectorProviderId = "github" | "gitlab" | "clickup";
export type ConnectorConnectionStatus = "connected" | "error" | "disconnected";

export interface GithubConnectionConfig {
  owner?: string;
  repo?: string;
}

export interface GitlabConnectionConfig {
  projectId?: string;
}

export interface ClickUpConnectionConfig {
  teamId?: string;
  listId?: string;
  subscribedListIds?: string[];
  listProjectBindings?: Record<string, string>;
  cachedResources?: ConnectorResourceOption[];
  resourcesSyncedAt?: string;
}

export interface ConnectorConnectionConfig {
  projectIds?: string[];
  github?: GithubConnectionConfig;
  gitlab?: GitlabConnectionConfig;
  clickup?: ClickUpConnectionConfig;
}

export type ConnectorAuthMethod = "token" | "gh_cli";

export type ProjectSelection = "automatic" | string[] | null;

export interface ConnectorConnection {
  defaultProjectAccess?: true;
  listEnrollments?: Record<string, string>;
  identity?: {
    domain: "engineering";
    issuer: string;
    subject: string;
    generation: number;
  };
  credentialId?: string;
  id: string;
  providerId: ConnectorProviderId;
  status: ConnectorConnectionStatus;
  authMethod: ConnectorAuthMethod;
  accountLabel?: string;
  scopes?: string[];
  connectedAt: string;
  lastError?: string;
  config: ConnectorConnectionConfig;
}

export interface ConnectorTokenPayload {
  accessToken: string;
  tokenType?: string;
}

export interface ConnectorProviderDef {
  id: ConnectorProviderId | GoogleProvider;
  displayName: string;
  tokenHint: string;
  tokenHelpUrl?: string;
}

export interface ConnectorProviderStatus extends ConnectorProviderDef {
  ghCliAvailable?: boolean;
}

export interface ConnectorResourceOption {
  id: string;
  label: string;
  meta?: Record<string, string>;
}

export interface ConnectorsState {
  providers: ConnectorProviderStatus[];
  connections: ConnectorConnection[];
}
