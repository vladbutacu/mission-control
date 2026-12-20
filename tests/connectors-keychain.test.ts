import { expect, it, vi } from "vitest";

const execute = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ execFile: execute }));

it("only treats a missing Keychain credential as already deleted", async () => {
  vi.resetModules();
  const { KeychainConnectorVault } = await import("../src/connectors/vault/keychain.ts");
  const vault = new KeychainConnectorVault();
  for (const code of [36, 44, 0]) {
    execute.mockImplementationOnce((_, __, done) => done(code ? { code, stderr: "private" } : null));
    const result = vault.delete("fixture");
    if (code === 36) await expect(result).rejects.toThrow(/^Could not delete the connector credential from Keychain\.$/);
    else await expect(result).resolves.toBeUndefined();
  }
});
