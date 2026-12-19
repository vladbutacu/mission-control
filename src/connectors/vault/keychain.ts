import { execFile } from "node:child_process";
import { promisify } from "node:util";

import type { ConnectorTokenPayload } from "../../core/types.ts";
import type { ConnectorVault } from "./types.ts";

const execFileAsync = promisify(execFile);
const SERVICE = "personal-agent-harness";

function accountFor(connectionId: string): string {
  return `connection:${connectionId}`;
}

function serializeToken(token: ConnectorTokenPayload): string {
  return JSON.stringify(token);
}

export async function readKeychainToken(result: Promise<{ stdout: string }>): Promise<ConnectorTokenPayload | null> {
  try {
    const { stdout } = await result;
    const token = JSON.parse(stdout) as ConnectorTokenPayload;
    if (typeof token.accessToken === "string" && token.accessToken) return token;
  } catch (error) {
    // The security CLI returns the low byte of errSecItemNotFound (-25300).
    if ((error as { code?: unknown } | null)?.code === 44) return null;
  }
  throw Error("Could not read the connector credential from Keychain.");
}

export class KeychainConnectorVault implements ConnectorVault {
  get(connectionId: string): Promise<ConnectorTokenPayload | null> {
    return readKeychainToken(execFileAsync("security", [
      "find-generic-password", "-a", accountFor(connectionId), "-s", SERVICE, "-w"
    ]));
  }

  async set(connectionId: string, token: ConnectorTokenPayload): Promise<void> {
    const args = [
      "add-generic-password",
      "-U",
      "-a",
      accountFor(connectionId),
      "-s",
      SERVICE,
      "-w",
      serializeToken(token)
    ];
    await execFileAsync("security", args);
  }

  async delete(connectionId: string): Promise<void> {
    try {
      await execFileAsync("security", [
        "delete-generic-password",
        "-a",
        accountFor(connectionId),
        "-s",
        SERVICE
      ]);
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 44) {
        throw Error("Could not delete the connector credential from Keychain.");
      }
    }
  }
}
